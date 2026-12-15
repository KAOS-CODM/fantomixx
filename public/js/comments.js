document.addEventListener("DOMContentLoaded", () => {
  document.addEventListener("fantomixx:comic-ready", event => {
    const comic = event.detail.comic;
    const main = document.querySelector("main.page-wrapper");
    if (!comic?.id || !main) return;

    const section = document.createElement("section");
    section.className = "commentary-section";
    section.id = "commentary";
    section.setAttribute("aria-labelledby", "commentary-title");
    main.append(section);
    const threadRevealCounts = new Map();
    const iconPaths = {
      like: "M7 10v12H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h3Zm0 0 4-7a3 3 0 0 1 2 3v4h5.8a2 2 0 0 1 1.9 2.6l-2.3 8a2 2 0 0 1-1.9 1.4H7",
      reply: "m10 8-4 4 4 4M6 12h8a4 4 0 0 1 4 4v2",
      viewReplies: "M21 11.5a8.5 8.5 0 0 1-8.5 8.5 8.4 8.4 0 0 1-4-.99L3 21l1.99-5.5A8.5 8.5 0 1 1 21 11.5ZM8 10h8M8 14h5",
      edit: "m12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4Z",
      delete: "M3 6h18M8 6V4h8v2m3 0-1 14H6L5 6m5 4v6m4-6v6"
    };

    const makeIcon = name => {
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("viewBox", "0 0 24 24");
      svg.setAttribute("aria-hidden", "true");
      svg.setAttribute("focusable", "false");
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", iconPaths[name]);
      svg.append(path);
      return svg;
    };

    const makeIconButton = (name, label) => {
      const button = document.createElement("button");
      button.className = "comment-item__icon-button";
      button.type = "button";
      button.setAttribute("aria-label", label);
      button.title = label;
      button.append(makeIcon(name));
      return button;
    };

    const request = async (url, options = {}) => {
      const response = await fetch(url, {
        credentials: "same-origin",
        cache: "no-store",
        ...options,
        headers: {
          ...(options.headers || {}),
          ...(options.body ? { "Content-Type": "application/json" } : {})
        }
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const error = new Error(data.error || "The request could not be completed.");
        error.status = response.status;
        throw error;
      }
      return data;
    };

    const makeLoginLink = (path, label) => {
      const link = document.createElement("a");
      link.href = `${path}?next=${encodeURIComponent(`${location.pathname}${location.search}#commentary`)}`;
      link.textContent = label;
      return link;
    };

    const loadComments = async (announce = "") => {
      section.replaceChildren();
      const heading = document.createElement("div");
      heading.className = "commentary-heading";
      const title = document.createElement("h2");
      title.id = "commentary-title";
      title.textContent = "Discussion";
      const count = document.createElement("p");
      count.textContent = "Loading comments…";
      count.setAttribute("role", "status");
      heading.append(title, count);
      section.append(heading);

      try {
        const data = await request(`/api/comics/${encodeURIComponent(comic.id)}/comments`);
        const comments = Array.isArray(data.comments) ? data.comments : [];
        count.textContent = `${comments.length} ${comments.length === 1 ? "comment" : "comments"}`;

        if (data.authenticated) {
          const form = document.createElement("form");
          form.className = "commentary-composer";
          const label = document.createElement("label");
          label.htmlFor = "new-comment";
          label.textContent = "Add to the discussion";
          const textarea = document.createElement("textarea");
          textarea.id = "new-comment";
          textarea.name = "content";
          textarea.maxLength = 2000;
          textarea.required = true;
          textarea.placeholder = "Share your thoughts about this comic…";
          const footer = document.createElement("div");
          footer.className = "commentary-composer__footer";
          const hint = document.createElement("span");
          hint.className = "commentary-composer__hint";
          hint.textContent = "Up to 2,000 characters.";
          const submit = document.createElement("button");
          submit.className = "button";
          submit.type = "submit";
          submit.textContent = "Post comment";
          const message = document.createElement("p");
          message.className = "form-message";
          message.setAttribute("role", "status");
          message.setAttribute("aria-live", "polite");
          footer.append(hint, submit);
          form.append(label, textarea, footer, message);
          section.append(form);

          form.addEventListener("submit", async submitEvent => {
            submitEvent.preventDefault();
            if (!form.reportValidity()) return;
            submit.disabled = true;
            submit.textContent = "Posting…";
            message.textContent = "";
            try {
              await request(`/api/comics/${encodeURIComponent(comic.id)}/comments`, {
                method: "POST",
                body: JSON.stringify({ content: textarea.value })
              });
              await loadComments("Your comment was posted.");
            } catch (error) {
              message.textContent = error.message;
              if (error.status === 401) {
                message.append(" ", makeLoginLink("/login", "Log in again"));
              }
            } finally {
              submit.disabled = false;
              submit.textContent = "Post comment";
            }
          });
        } else {
          const prompt = document.createElement("div");
          prompt.className = "commentary-composer";
          const text = document.createElement("p");
          text.textContent = "Log in to join the discussion.";
          const links = document.createElement("div");
          links.className = "commentary-composer__footer";
          links.append(makeLoginLink("/login", "Log in"), makeLoginLink("/signup", "Create an account"));
          prompt.append(text, links);
          section.append(prompt);
        }

        if (announce) {
          const confirmation = document.createElement("p");
          confirmation.className = "commentary-composer__hint";
          confirmation.setAttribute("role", "status");
          confirmation.textContent = announce;
          section.append(confirmation);
        }

        const list = document.createElement("ol");
        list.className = "comment-list";
        list.setAttribute("aria-label", "Comic comments");
        if (!comments.length) {
          const empty = document.createElement("li");
          empty.className = "status-message";
          empty.textContent = "No comments yet. Start the conversation.";
          list.append(empty);
        }

        const commentsById = new Map(comments.map(comment => [comment.id, { ...comment, replies: [] }]));
        const roots = [];
        comments.forEach(comment => {
          const item = commentsById.get(comment.id);
          const parent = comment.parentComment && commentsById.get(comment.parentComment);
          if (parent && parent.id !== item.id) {
            item.parent = parent;
            parent.replies.push(item);
          } else {
            roots.push(item);
          }
        });
        roots.forEach(comment => list.append(renderComment(comment, data.authenticated)));
        section.append(list);
      } catch (error) {
        console.error("Could not load comic discussion:", error);
        const status = document.createElement("p");
        status.className = "status-message status-message--error";
        status.setAttribute("role", "alert");
        status.textContent = "Comments could not be loaded. Please try again later.";
        section.append(status);
      }
    };

    const getThreadReplies = comment => {
      const replies = [];
      const pending = [...comment.replies];
      while (pending.length) {
        const reply = pending.pop();
        replies.push(reply);
        pending.push(...reply.replies);
      }
      return replies.sort(
        (a, b) => (Date.parse(b.created) || 0) - (Date.parse(a.created) || 0)
      );
    };

    function renderComment(comment, authenticated, isThreadReply = false) {
      const item = document.createElement("li");
      item.className = "comment-item";

      const header = document.createElement("div");
      header.className = "comment-item__header";
      const author = document.createElement("span");
      author.className = "comment-item__author";
      author.textContent = comment.author?.name || "Reader";
      const date = document.createElement("time");
      date.className = "comment-item__date";
      date.dateTime = comment.created || "";
      date.textContent = comment.created
        ? new Date(comment.created).toLocaleString()
        : "Date unavailable";
      header.append(author, date);

      let replyContext = null;
      if (comment.parent) {
        replyContext = document.createElement("div");
        replyContext.className = "comment-item__reply-context";
        const label = document.createElement("span");
        label.textContent = "Replying to ";
        const parentAuthor = document.createElement("span");
        parentAuthor.className = "comment-item__reply-author";
        parentAuthor.textContent = comment.parent.author?.name || "Reader";
        replyContext.append(label, parentAuthor);
        const parentExcerpt = String(comment.parent.content || "").replace(/\s+/g, " ").trim();
        if (parentExcerpt) {
          const preview = document.createElement("blockquote");
          preview.className = "comment-item__reply-preview";
          preview.textContent = parentExcerpt.length > 180
            ? `${parentExcerpt.slice(0, 177)}…`
            : parentExcerpt;
          replyContext.append(preview);
        }
      }

      const content = document.createElement("p");
      content.className = "comment-item__content";
      content.textContent = comment.content;
      const actions = document.createElement("div");
      actions.className = "comment-item__actions";
      const reply = makeIconButton("reply", `Reply to ${comment.author?.name || "Reader"}`);
      reply.setAttribute("aria-expanded", "false");
      const replyArea = document.createElement("div");
      replyArea.className = "comment-item__reply-area";
      replyArea.id = `reply-area-${comment.id}`;
      replyArea.hidden = true;
      reply.setAttribute("aria-controls", replyArea.id);
      const like = makeIconButton("like", "");
      const likeCount = document.createElement("span");
      likeCount.className = "comment-item__like-count";
      like.setAttribute("aria-pressed", String(Boolean(comment.liked)));
      const updateLikeButton = () => {
        const total = Number(comment.likeCount) || 0;
        like.setAttribute("aria-pressed", String(Boolean(comment.liked)));
        like.setAttribute("aria-label", `${comment.liked ? "Unlike" : "Like"} comment · ${total} ${total === 1 ? "like" : "likes"}`);
        like.title = `${comment.liked ? "Unlike" : "Like"} comment`;
        likeCount.textContent = String(total);
      };
      like.append(likeCount);
      updateLikeButton();
      actions.append(like, reply);

      const error = document.createElement("p");
      error.className = "comment-item__error";
      error.setAttribute("role", "status");
      error.setAttribute("aria-live", "polite");

      like.addEventListener("click", async () => {
        const oldLiked = like.getAttribute("aria-pressed") === "true";
        const oldCount = Number(comment.likeCount) || 0;
        const desired = !oldLiked;
        like.disabled = true;
        like.setAttribute("aria-pressed", String(desired));
        comment.liked = desired;
        comment.likeCount = Math.max(0, oldCount + (desired ? 1 : -1));
        updateLikeButton();
        error.textContent = "";
        try {
          const result = await request(`/api/comments/${encodeURIComponent(comment.id)}/like`, {
            method: "PUT",
            body: JSON.stringify({ liked: desired })
          });
          comment.liked = result.liked;
          comment.likeCount = result.likeCount;
          like.setAttribute("aria-pressed", String(result.liked));
          updateLikeButton();
        } catch (requestError) {
          comment.liked = oldLiked;
          comment.likeCount = oldCount;
          like.setAttribute("aria-pressed", String(oldLiked));
          updateLikeButton();
          error.textContent = requestError.message;
        } finally {
          like.disabled = false;
        }
      });

      reply.addEventListener("click", () => {
        const opening = replyArea.hidden;
        replyArea.hidden = !opening;
        reply.setAttribute("aria-expanded", String(opening));
        if (!opening) return;

        replyArea.replaceChildren();
        if (!authenticated) {
          const prompt = document.createElement("p");
          prompt.className = "comment-reply-prompt";
          prompt.append("Log in to reply. ");
          prompt.append(makeLoginLink("/login", "Log in"), " or ", makeLoginLink("/signup", "create an account"));
          replyArea.append(prompt);
          return;
        }

        const form = document.createElement("form");
        form.className = "comment-reply-form";
        const label = document.createElement("label");
        label.htmlFor = `reply-comment-${comment.id}`;
        label.textContent = `Reply to ${comment.author?.name || "Reader"}`;
        const textarea = document.createElement("textarea");
        textarea.id = label.htmlFor;
        textarea.name = "content";
        textarea.maxLength = 2000;
        textarea.required = true;
        textarea.placeholder = "Write a reply…";
        const footer = document.createElement("div");
        footer.className = "comment-edit-form__actions";
        const send = document.createElement("button");
        send.className = "comment-item__button";
        send.type = "submit";
        send.textContent = "Send reply";
        const cancel = document.createElement("button");
        cancel.className = "comment-item__button";
        cancel.type = "button";
        cancel.textContent = "Cancel";
        const replyError = document.createElement("p");
        replyError.className = "comment-item__error";
        replyError.setAttribute("role", "status");
        replyError.setAttribute("aria-live", "polite");
        footer.append(send, cancel);
        form.append(label, textarea, footer, replyError);
        replyArea.append(form);
        textarea.focus();

        cancel.addEventListener("click", () => {
          replyArea.hidden = true;
          reply.setAttribute("aria-expanded", "false");
          reply.focus();
        });
        form.addEventListener("submit", async submitEvent => {
          submitEvent.preventDefault();
          if (!form.reportValidity()) return;
          send.disabled = true;
          send.textContent = "Sending…";
          replyError.textContent = "";
          try {
            await request(`/api/comics/${encodeURIComponent(comic.id)}/comments`, {
              method: "POST",
              body: JSON.stringify({ content: textarea.value, parentComment: comment.id })
            });
            await loadComments("Your reply was posted.");
          } catch (requestError) {
            replyError.textContent = requestError.message;
            if (requestError.status === 401) {
              replyError.append(" ", makeLoginLink("/login", "Log in again"));
            }
          } finally {
            send.disabled = false;
            send.textContent = "Send reply";
          }
        });
      });

      const manageUntil = comment.manageUntil ? Date.parse(comment.manageUntil) : null;
      const canManageNow = comment.isOwner
        && comment.canEdit
        && comment.canDelete
        && (manageUntil === null || (Number.isFinite(manageUntil) && Date.now() < manageUntil));
      if (canManageNow) {
        const edit = document.createElement("button");
        edit.className = "comment-item__icon-button";
        edit.type = "button";
        edit.setAttribute("aria-label", "Edit comment");
        edit.title = "Edit comment";
        edit.append(makeIcon("edit"));
        const remove = makeIconButton("delete", "Delete comment");
        actions.append(edit, remove);

        const editForm = document.createElement("form");
        editForm.className = "comment-edit-form";
        editForm.hidden = true;
        const editLabel = document.createElement("label");
        editLabel.htmlFor = `edit-comment-${comment.id}`;
        editLabel.textContent = "Edit your comment";
        const editArea = document.createElement("textarea");
        editArea.id = editLabel.htmlFor;
        editArea.name = "content";
        editArea.maxLength = 2000;
        editArea.required = true;
        editArea.value = comment.content;
        const editActions = document.createElement("div");
        editActions.className = "comment-edit-form__actions";
        const save = document.createElement("button");
        save.className = "comment-item__button";
        save.type = "submit";
        save.textContent = "Save changes";
        const cancel = document.createElement("button");
        cancel.className = "comment-item__button";
        cancel.type = "button";
        cancel.textContent = "Cancel";
        editActions.append(save, cancel);
        editForm.append(editLabel, editArea, editActions);

        edit.addEventListener("click", () => {
          editForm.hidden = !editForm.hidden;
          if (!editForm.hidden) editArea.focus();
        });
        cancel.addEventListener("click", () => {
          editArea.value = comment.content;
          editForm.hidden = true;
          edit.focus();
        });
        editForm.addEventListener("submit", async submitEvent => {
          submitEvent.preventDefault();
          if (!editForm.reportValidity()) return;
          save.disabled = true;
          try {
            await request(`/api/comments/${encodeURIComponent(comment.id)}`, {
              method: "PATCH",
              body: JSON.stringify({ content: editArea.value })
            });
            await loadComments("Your comment was updated.");
          } catch (requestError) {
            error.textContent = requestError.message;
          } finally {
            save.disabled = false;
          }
        });
        remove.addEventListener("click", async () => {
          if (!window.confirm("Delete your comment? Its replies will remain in the discussion, and its likes will be removed.")) return;
          remove.disabled = true;
          try {
            await request(`/api/comments/${encodeURIComponent(comment.id)}`, { method: "DELETE" });
            await loadComments("Your comment was deleted.");
          } catch (requestError) {
            error.textContent = requestError.message;
          } finally {
            remove.disabled = false;
          }
        });
        const editWindowNotice = document.createElement("p");
        editWindowNotice.className = "comment-item__notice";
        editWindowNotice.textContent = "Comments can only be edited or deleted within 5 minutes of posting.";
        editWindowNotice.hidden = true;
        item.append(
          header,
          ...(replyContext ? [replyContext] : []),
          content,
          editWindowNotice,
          actions,
          replyArea,
          editForm,
          error
        );
        if (Number.isFinite(manageUntil)) {
          window.setTimeout(() => {
            edit.hidden = true;
            remove.hidden = true;
            editForm.hidden = true;
            editWindowNotice.hidden = false;
          }, Math.max(0, manageUntil - Date.now()));
        }
      } else {
        const editWindowNotice = comment.isOwner
          ? document.createElement("p")
          : null;
        if (editWindowNotice) {
          editWindowNotice.className = "comment-item__notice";
          editWindowNotice.textContent = "Comments can only be edited or deleted within 5 minutes of posting.";
        }
        item.append(
          header,
          ...(replyContext ? [replyContext] : []),
          content,
          ...(editWindowNotice ? [editWindowNotice] : []),
          actions,
          replyArea,
          error
        );
      }

      if (comment.replies.length && !isThreadReply) {
        const threadReplies = getThreadReplies(comment);
        const totalReplies = threadReplies.length;
        const replies = document.createElement("ol");
        replies.className = "comment-list comment-list--replies";
        replies.setAttribute("aria-label", `Replies to ${comment.author?.name || "Reader"}`);
        replies.id = `replies-${comment.id}`;
        replies.hidden = true;
        const viewReplies = makeIconButton("viewReplies", "");
        viewReplies.classList.add("comment-item__thread-button");
        viewReplies.setAttribute("aria-expanded", "false");
        viewReplies.setAttribute("aria-controls", replies.id);
        const replyCount = document.createElement("span");
        replyCount.className = "comment-item__like-count";
        replyCount.textContent = String(totalReplies);
        viewReplies.append(replyCount);
        const updateViewButton = () => {
          const label = `${replies.hidden ? "View" : "Hide"} ${totalReplies === 1 ? "reply" : "replies"}`;
          viewReplies.setAttribute("aria-label", `${label} · ${totalReplies}`);
          viewReplies.title = `${label} (${totalReplies})`;
          viewReplies.setAttribute("aria-expanded", String(!replies.hidden));
        };
        updateViewButton();
        actions.append(viewReplies);

        const controls = document.createElement("div");
        controls.className = "comment-item__thread-controls";
        const more = document.createElement("button");
        more.className = "comment-item__thread-toggle";
        more.type = "button";
        more.setAttribute("aria-expanded", "false");
        more.setAttribute("aria-controls", `replies-${comment.id}`);
        const less = document.createElement("button");
        less.className = "comment-item__thread-toggle";
        less.type = "button";
        less.textContent = "See less";
        less.hidden = true;
        controls.hidden = true;

        const renderReplies = () => {
          const visibleCount = Math.min(totalReplies, threadRevealCounts.get(comment.id) || 3);
          replies.replaceChildren();
          threadReplies
            .slice(0, visibleCount)
            .forEach(threadReply => replies.append(renderComment(threadReply, authenticated, true)));
          more.hidden = visibleCount >= totalReplies;
          more.textContent = `More replies (${totalReplies - visibleCount})`;
          more.setAttribute("aria-expanded", String(visibleCount > 3));
          less.hidden = visibleCount <= 3;
        };

        viewReplies.addEventListener("click", () => {
          if (replies.hidden) {
            replies.hidden = false;
            threadRevealCounts.set(comment.id, 3);
            renderReplies();
          } else {
            replies.hidden = true;
            replies.replaceChildren();
            threadRevealCounts.delete(comment.id);
          }
          controls.hidden = replies.hidden || totalReplies <= 3;
          updateViewButton();
        });

        more.addEventListener("click", () => {
          const current = threadRevealCounts.get(comment.id) || 3;
          threadRevealCounts.set(comment.id, Math.min(totalReplies, current + 3));
          renderReplies();
          if (more.hidden) less.focus();
        });
        less.addEventListener("click", () => {
          threadRevealCounts.set(comment.id, 3);
          renderReplies();
          more.focus();
        });
        item.append(replies);
        if (totalReplies > 3) {
          controls.append(more, less);
          item.append(controls);
        }
      }
      return item;
    }

    loadComments();
  });
});
