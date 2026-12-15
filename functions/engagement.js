import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const GUEST_COOKIE = "fantomixx_guest";
const GUEST_COOKIE_MAX_AGE = 365 * 24 * 60 * 60 * 1000;
const POCKETBASE_ID = /^[a-z0-9]{15}$/;
export const COMMENT_EDIT_DELETE_WINDOW_MS = 5 * 60 * 1000;

function isPocketBaseId(value) {
  return typeof value === "string" && POCKETBASE_ID.test(value);
}

function parseCookie(req, name) {
  const cookies = String(req.headers.cookie || "").split(";");
  for (const item of cookies) {
    const separator = item.indexOf("=");
    if (separator < 0 || item.slice(0, separator).trim() !== name) continue;
    try {
      return decodeURIComponent(item.slice(separator + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

function verifyGuestCookie(req, secret) {
  const value = parseCookie(req, GUEST_COOKIE);
  if (!value) return null;

  const [id, signature, extra] = value.split(".");
  if (extra || !/^[A-Za-z0-9_-]{43}$/.test(id || "") || !/^[A-Za-z0-9_-]{43}$/.test(signature || "")) {
    return null;
  }

  const expected = createHmac("sha256", secret).update(id).digest();
  const provided = Buffer.from(signature, "base64url");
  if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
    return null;
  }
  return id;
}

function issueGuestCookie(req, res, secret) {
  const id = randomBytes(32).toString("base64url");
  const signature = createHmac("sha256", secret).update(id).digest("base64url");
  res.cookie(GUEST_COOKIE, `${id}.${signature}`, {
    httpOnly: true,
    maxAge: GUEST_COOKIE_MAX_AGE,
    path: "/",
    sameSite: "strict",
    secure: req.secure
  });
  return id;
}

function createRateLimiter({ limit, windowMs }) {
  const attempts = new Map();
  return (req, res, next) => {
    const key = req.ip || req.socket.remoteAddress || "unknown";
    const now = Date.now();
    let entry = attempts.get(key);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
      attempts.set(key, entry);
    }
    entry.count += 1;

    if (attempts.size > 5000) {
      for (const [candidate, value] of attempts) {
        if (now >= value.resetAt) attempts.delete(candidate);
      }
    }

    if (entry.count > limit) {
      res.set("Retry-After", String(Math.ceil((entry.resetAt - now) / 1000)));
      return res.status(429).json({ error: "Too many requests. Please try again later." });
    }
    next();
  };
}

function accountRelation(account) {
  return account.collectionName === "admins"
    ? { admin: account.id }
    : { user: account.id };
}

function accountFilter(account) {
  const field = account.collectionName === "admins" ? "admin" : "user";
  return `${field} = "${account.id}"`;
}

function accountOwnership(record, account, userField, adminField) {
  return account.collectionName === "admins"
    ? record[adminField] === account.id
    : record[userField] === account.id;
}

export function canManageComment(record, account, now = Date.now()) {
  if (!account || !accountOwnership(record, account, "author_user", "author_admin")) {
    return false;
  }
  if (account.collectionName === "admins") return true;

  const createdAt = Date.parse(record.created);
  return Number.isFinite(createdAt)
    && createdAt <= now
    && now < createdAt + COMMENT_EDIT_DELETE_WINDOW_MS;
}

function orFilter(field, ids) {
  return ids.map(id => `${field} = "${id}"`).join(" || ");
}

function makeGuestIdentity(id) {
  return `guest:${createHash("sha256").update(id).digest("hex")}`;
}

function commentText(value) {
  if (typeof value !== "string") return null;
  const content = value
    .normalize("NFC")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .trim();
  const length = Array.from(content).length;
  return length > 0 && length <= 2000 ? content : null;
}

async function findFirstOrNull(collection, filter) {
  try {
    return await collection.getFirstListItem(filter, { requestKey: null });
  } catch (error) {
    if (error?.status === 404) return null;
    throw error;
  }
}

function sendFailure(res, error, context, message) {
  console.error(`${context} (${error?.status || "unknown"}):`, error?.message || error);
  res.status(error?.status === 404 ? 404 : 500).json({ error: message });
}

export function registerEngagementRoutes(app, {
  getAuthenticatedAccount,
  getSuperuserClient,
  normalizePublicComic,
  requireAuthenticatedAccount,
  sessionSecret
}) {
  const likeRateLimit = createRateLimiter({ limit: 120, windowMs: 15 * 60 * 1000 });
  const commentRateLimit = createRateLimiter({ limit: 10, windowMs: 15 * 60 * 1000 });

  async function getViewer(req, res) {
    const account = await getAuthenticatedAccount(req);
    if (account) {
      return {
        account,
        identity: `${account.collectionName}:${account.id}`
      };
    }

    const id = verifyGuestCookie(req, sessionSecret) || issueGuestCookie(req, res, sessionSecret);
    return {
      account: null,
      identity: makeGuestIdentity(id)
    };
  }

  async function likeSummary(adminPB, collectionName, targetField, ids, identity) {
    const counts = new Map(ids.map(id => [id, 0]));
    const liked = new Set();
    if (!ids.length) return { counts, liked };

    const collection = adminPB.collection(collectionName);
    const [records, viewerRecords] = await Promise.all([
      collection.getFullList({
        filter: orFilter(targetField, ids),
        requestKey: null
      }),
      collection.getFullList({
        filter: `(${orFilter(targetField, ids)}) && identity = "${identity}"`,
        requestKey: null
      })
    ]);

    for (const record of records) {
      const targetId = record[targetField];
      counts.set(targetId, (counts.get(targetId) || 0) + 1);
    }
    viewerRecords.forEach(record => liked.add(record[targetField]));
    return { counts, liked };
  }

  async function setLike({ adminPB, collectionName, targetField, targetId, liked, viewer }) {
    const collection = adminPB.collection(collectionName);
    const filter = `${targetField} = "${targetId}" && identity = "${viewer.identity}"`;
    const existing = await findFirstOrNull(collection, filter);

    if (liked && !existing) {
      const payload = {
        [targetField]: targetId,
        identity: viewer.identity,
        ...(viewer.account ? accountRelation(viewer.account) : {})
      };
      try {
        await collection.create(payload, { requestKey: null });
      } catch (error) {
        if (error?.status !== 400) throw error;
        const duplicate = await findFirstOrNull(collection, filter);
        if (!duplicate) throw error;
      }
    } else if (!liked && existing) {
      try {
        await collection.delete(existing.id, { requestKey: null });
      } catch (error) {
        if (error?.status !== 404) throw error;
      }
    }

    const current = await collection.getFullList({
      filter: `${targetField} = "${targetId}"`,
      requestKey: null
    });
    return {
      liked,
      likeCount: current.length
    };
  }

  async function getLikeState(req, res, targetType, targetId, desired) {
    if (!isPocketBaseId(targetId)) {
      return res.status(400).json({ error: "Invalid record ID." });
    }
    if (typeof desired !== "boolean") {
      return res.status(400).json({ error: "The liked value must be true or false." });
    }

    try {
      const adminPB = await getSuperuserClient();
      const viewer = await getViewer(req, res);
      const isComic = targetType === "comic";
      const targetCollection = isComic ? "comics" : "comic_comments";
      const targetField = isComic ? "comic" : "comment";
      const likesCollection = isComic ? "comic_likes" : "comment_likes";
      await adminPB.collection(targetCollection).getOne(targetId, { requestKey: null });
      const result = await setLike({
        adminPB,
        collectionName: likesCollection,
        targetField,
        targetId,
        liked: desired,
        viewer
      });
      res.set("Cache-Control", "private, no-store");
      return res.json(result);
    } catch (error) {
      return sendFailure(res, error, `Could not update ${targetType} like`, `Could not update ${targetType} like.`);
    }
  }

  async function listAccountItems(req, res, collectionName) {
    try {
      const account = req.authenticatedAccount;
      const adminPB = await getSuperuserClient();
      const records = await adminPB.collection(collectionName).getFullList({
        filter: accountFilter(account),
        expand: "comic",
        sort: "-created",
        requestKey: null
      });
      const items = records.flatMap(record => {
        const comic = record.expand?.comic;
        if (!comic) return [];
        return [{
          comic: normalizePublicComic(comic, req),
          created: record.created
        }];
      });
      res.set("Cache-Control", "private, no-store");
      return res.json({ items });
    } catch (error) {
      return sendFailure(res, error, `Could not load ${collectionName}`, "Could not load your saved comics.");
    }
  }

  async function addAccountItem(req, res, collectionName) {
    const comicId = req.params.comicId;
    if (!isPocketBaseId(comicId)) {
      return res.status(400).json({ error: "Invalid comic ID." });
    }

    try {
      const adminPB = await getSuperuserClient();
      await adminPB.collection("comics").getOne(comicId, { requestKey: null });
      const owner = req.authenticatedAccount;
      const collection = adminPB.collection(collectionName);
      const filter = `${accountFilter(owner)} && comic = "${comicId}"`;
      const existing = await findFirstOrNull(collection, filter);
      if (existing) return res.json({ ok: true, created: false });

      try {
        await collection.create({
          ...accountRelation(owner),
          comic: comicId
        }, { requestKey: null });
      } catch (error) {
        if (error?.status !== 400) throw error;
        const duplicate = await findFirstOrNull(collection, filter);
        if (!duplicate) throw error;
      }
      return res.status(201).json({ ok: true, created: true });
    } catch (error) {
      return sendFailure(res, error, `Could not add comic to ${collectionName}`, "Could not save this comic.");
    }
  }

  async function removeAccountItem(req, res, collectionName) {
    const comicId = req.params.comicId;
    if (!isPocketBaseId(comicId)) {
      return res.status(400).json({ error: "Invalid comic ID." });
    }

    try {
      const adminPB = await getSuperuserClient();
      const collection = adminPB.collection(collectionName);
      const existing = await findFirstOrNull(
        collection,
        `${accountFilter(req.authenticatedAccount)} && comic = "${comicId}"`
      );
      if (existing) {
        try {
          await collection.delete(existing.id, { requestKey: null });
        } catch (error) {
          if (error?.status !== 404) throw error;
        }
      }
      return res.json({ ok: true });
    } catch (error) {
      return sendFailure(res, error, `Could not remove comic from ${collectionName}`, "Could not remove this comic.");
    }
  }

  async function serializeComments(adminPB, comments, viewer) {
    const commentIds = comments.map(comment => comment.id);
    const likes = await likeSummary(adminPB, "comment_likes", "comment", commentIds, viewer.identity);
    return comments.map(comment => {
      const author = comment.expand?.author_user || comment.expand?.author_admin || null;
      const authorIsAdmin = Boolean(comment.expand?.author_admin);
      const isOwner = viewer.account && (authorIsAdmin
        ? viewer.account.collectionName === "admins" && comment.author_admin === viewer.account.id
        : viewer.account.collectionName === "users" && comment.author_user === viewer.account.id);
      const canManage = Boolean(isOwner && canManageComment(comment, viewer.account));
      const createdAt = isOwner && viewer.account.collectionName === "users"
        ? Date.parse(comment.created)
        : NaN;
      return {
        id: comment.id,
        content: comment.content,
        parentComment: comment.parent_comment || null,
        created: comment.created,
        updated: comment.updated,
        author: {
          id: author?.id || null,
          name: author?.name?.trim() || (authorIsAdmin ? "Fantomixx editor" : "Reader")
        },
        likeCount: likes.counts.get(comment.id) || 0,
        liked: likes.liked.has(comment.id),
        isOwner: Boolean(isOwner),
        canEdit: canManage,
        canDelete: canManage,
        manageUntil: Number.isFinite(createdAt)
          ? new Date(createdAt + COMMENT_EDIT_DELETE_WINDOW_MS).toISOString()
          : null
      };
    });
  }

  app.get("/api/engagement/comics", async (req, res) => {
    const values = String(req.query.ids || "").split(",").filter(Boolean);
    const ids = [...new Set(values)];
    if (ids.length > 50 || ids.some(id => !isPocketBaseId(id))) {
      return res.status(400).json({ error: "Provide up to 50 valid comic IDs." });
    }

    try {
      const adminPB = await getSuperuserClient();
      const viewer = await getViewer(req, res);
      const likes = await likeSummary(adminPB, "comic_likes", "comic", ids, viewer.identity);
      let readingList = new Set();
      let favorites = new Set();

      if (viewer.account && ids.length) {
        const comicFilter = `(${orFilter("comic", ids)})`;
        const [readingRecords, favoriteRecords] = await Promise.all([
          adminPB.collection("reading_list").getFullList({
            filter: `${accountFilter(viewer.account)} && ${comicFilter}`,
            requestKey: null
          }),
          adminPB.collection("favorites").getFullList({
            filter: `${accountFilter(viewer.account)} && ${comicFilter}`,
            requestKey: null
          })
        ]);
        readingList = new Set(readingRecords.map(record => record.comic));
        favorites = new Set(favoriteRecords.map(record => record.comic));
      }

      const items = Object.fromEntries(ids.map(id => [id, {
        likeCount: likes.counts.get(id) || 0,
        liked: likes.liked.has(id),
        inReadingList: readingList.has(id),
        isFavorite: favorites.has(id)
      }]));
      res.set("Cache-Control", "private, no-store");
      return res.json({
        authenticated: Boolean(viewer.account),
        items
      });
    } catch (error) {
      return sendFailure(res, error, "Could not load comic engagement", "Engagement details could not be loaded.");
    }
  });

  app.put("/api/comics/:comicId/like", likeRateLimit, (req, res) =>
    getLikeState(req, res, "comic", req.params.comicId, req.body?.liked));

  app.get("/api/comics/:comicId/comments", async (req, res) => {
    const comicId = req.params.comicId;
    if (!isPocketBaseId(comicId)) {
      return res.status(400).json({ error: "Invalid comic ID." });
    }

    try {
      const adminPB = await getSuperuserClient();
      const comic = await adminPB.collection("comics").getOne(comicId, { requestKey: null });
      const viewer = await getViewer(req, res);
      const comments = await adminPB.collection("comic_comments").getFullList({
        filter: `comic = "${comic.id}"`,
        expand: "author_user,author_admin",
        sort: "-created",
        requestKey: null
      });
      const items = await serializeComments(adminPB, comments, viewer);
      res.set("Cache-Control", "private, no-store");
      return res.json({
        authenticated: Boolean(viewer.account),
        comments: items
      });
    } catch (error) {
      return sendFailure(res, error, "Could not load comic comments", "Comments could not be loaded.");
    }
  });

  app.post("/api/comics/:comicId/comments", requireAuthenticatedAccount, commentRateLimit, async (req, res) => {
    const comicId = req.params.comicId;
    const parentCommentId = req.body?.parentComment ?? null;
    const content = commentText(req.body?.content);
    if (!isPocketBaseId(comicId)) {
      return res.status(400).json({ error: "Invalid comic ID." });
    }
    if (parentCommentId !== null && !isPocketBaseId(parentCommentId)) {
      return res.status(400).json({ error: "Invalid parent comment ID." });
    }
    if (!content) {
      return res.status(400).json({ error: "Comments must contain 1 to 2,000 characters." });
    }

    try {
      const adminPB = await getSuperuserClient();
      await adminPB.collection("comics").getOne(comicId, { requestKey: null });
      if (parentCommentId) {
        const parentComment = await adminPB.collection("comic_comments").getOne(parentCommentId, { requestKey: null });
        if (parentComment.comic !== comicId) {
          return res.status(400).json({ error: "Replies must belong to the same comic as their parent comment." });
        }
      }
      const account = req.authenticatedAccount;
      const author = accountRelation(account);
      const record = await adminPB.collection("comic_comments").create({
        comic: comicId,
        content,
        ...(parentCommentId ? { parent_comment: parentCommentId } : {}),
        ...(account.collectionName === "admins"
          ? { author_admin: author.admin }
          : { author_user: author.user })
      }, { requestKey: null });
      const viewer = {
        account,
        identity: `${account.collectionName}:${account.id}`
      };
      const [comment] = await serializeComments(adminPB, [{
        ...record,
        expand: {
          author_user: account.collectionName === "users" ? { id: account.id, name: account.name } : null,
          author_admin: account.collectionName === "admins" ? { id: account.id, name: account.name } : null
        }
      }], viewer);
      return res.status(201).json({ comment });
    } catch (error) {
      return sendFailure(res, error, "Could not create comment", "Your comment could not be submitted.");
    }
  });

  app.put("/api/comments/:commentId/like", likeRateLimit, (req, res) =>
    getLikeState(req, res, "comment", req.params.commentId, req.body?.liked));

  app.patch("/api/comments/:commentId", requireAuthenticatedAccount, commentRateLimit, async (req, res) => {
    const commentId = req.params.commentId;
    const content = commentText(req.body?.content);
    if (!isPocketBaseId(commentId)) {
      return res.status(400).json({ error: "Invalid comment ID." });
    }
    if (!content) {
      return res.status(400).json({ error: "Comments must contain 1 to 2,000 characters." });
    }

    try {
      const adminPB = await getSuperuserClient();
      const collection = adminPB.collection("comic_comments");
      const record = await collection.getOne(commentId, { expand: "author_user,author_admin", requestKey: null });
      if (!accountOwnership(record, req.authenticatedAccount, "author_user", "author_admin")) {
        return res.status(403).json({ error: "You can only edit your own comments." });
      }
      if (!canManageComment(record, req.authenticatedAccount)) {
        return res.status(403).json({ error: "Comments can only be edited or deleted within 5 minutes of posting." });
      }
      const updated = await collection.update(commentId, { content }, { requestKey: null });
      const viewer = {
        account: req.authenticatedAccount,
        identity: `${req.authenticatedAccount.collectionName}:${req.authenticatedAccount.id}`
      };
      const [comment] = await serializeComments(adminPB, [{
        ...updated,
        expand: record.expand
      }], viewer);
      return res.json({ comment });
    } catch (error) {
      return sendFailure(res, error, "Could not update comment", "Your comment could not be updated.");
    }
  });

  app.delete("/api/comments/:commentId", requireAuthenticatedAccount, commentRateLimit, async (req, res) => {
    const commentId = req.params.commentId;
    if (!isPocketBaseId(commentId)) {
      return res.status(400).json({ error: "Invalid comment ID." });
    }

    try {
      const adminPB = await getSuperuserClient();
      const collection = adminPB.collection("comic_comments");
      const record = await collection.getOne(commentId, { requestKey: null });
      if (!accountOwnership(record, req.authenticatedAccount, "author_user", "author_admin")) {
        return res.status(403).json({ error: "You can only delete your own comments." });
      }
      if (!canManageComment(record, req.authenticatedAccount)) {
        return res.status(403).json({ error: "Comments can only be edited or deleted within 5 minutes of posting." });
      }
      await collection.delete(commentId, { requestKey: null });
      return res.json({ ok: true });
    } catch (error) {
      return sendFailure(res, error, "Could not delete comment", "Your comment could not be deleted.");
    }
  });

  app.get("/api/account/profile", requireAuthenticatedAccount, (req, res) => {
    const account = req.authenticatedAccount;
    res.set("Cache-Control", "private, no-store");
    res.json({
      id: account.id,
      collection: account.collectionName,
      email: account.email,
      name: account.name,
      role: account.role,
      created: account.created
    });
  });

  app.patch("/api/account/profile", requireAuthenticatedAccount, async (req, res) => {
    const account = req.authenticatedAccount;
    if (account.collectionName !== "users") {
      return res.status(403).json({ error: "Profile settings are not available for administrator accounts." });
    }
    const name = typeof req.body?.name === "string"
      ? req.body.name.normalize("NFC").trim()
      : "";
    if (!name || Array.from(name).length > 60) {
      return res.status(400).json({ error: "Name must contain 1 to 60 characters." });
    }

    try {
      const adminPB = await getSuperuserClient();
      const updated = await adminPB.collection("users").update(account.id, { name }, { requestKey: null });
      res.set("Cache-Control", "private, no-store");
      return res.json({
        id: updated.id,
        collection: "users",
        email: updated.email,
        name: updated.name,
        role: updated.role === "admin" ? "admin" : "user",
        created: updated.created
      });
    } catch (error) {
      return sendFailure(res, error, "Could not update profile", "Your profile could not be updated.");
    }
  });

  for (const [route, collectionName] of [
    ["/api/account/library", "reading_list"],
    ["/api/account/favorites", "favorites"]
  ]) {
    app.get(route, requireAuthenticatedAccount, (req, res) => listAccountItems(req, res, collectionName));
    app.post(`${route}/:comicId`, requireAuthenticatedAccount, (req, res) => addAccountItem(req, res, collectionName));
    app.delete(`${route}/:comicId`, requireAuthenticatedAccount, (req, res) => removeAccountItem(req, res, collectionName));
  }
}
