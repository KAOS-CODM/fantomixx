const $ = (id) => document.getElementById(id);

/* =========================
   AUTH GUARD (SESSION ONLY)
========================= */
async function checkAuth() {
  try {
    const res = await fetch("/api/admin/session", {
      credentials: "include",
    });

    if (!res.ok) {
      window.location.href = "/admin-login";
    }
  } catch (err) {
    console.error("Auth check failed:", err);
    window.location.href = "/admin-login";
  }
}

/* =========================
   API WRAPPER (SESSION SAFE)
========================= */
async function api(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(err || "Request failed");
  }

  return res.json();
}

/* =========================
   LOAD COMICS
========================= */
async function loadComics() {
  $("listMsg").textContent = "Loading...";

  try {
    const comics = await api("/api/admin/comics");

    const tbody = $("comicsTable").querySelector("tbody");
    tbody.innerHTML = "";

    if (!comics.length) {
      const row = document.createElement("tr");
      const cell = document.createElement("td");
      cell.colSpan = 6;
      cell.textContent = "No comics yet. Create a comic below to get started.";
      row.append(cell);
      tbody.append(row);
    }

    comics.forEach((c) => {
      const tr = document.createElement("tr");

      tr.innerHTML = `
        <td>${c.id}</td>
        <td>${c.title || ""}</td>
        <td>${c.status || ""}</td>
        <td>${c.author || ""}</td>
        <td>
          <a href="#" class="viewChapters" data-id="${c.id}">View</a>
        </td>
        <td>
          <button class="fillBtn" data-id="${c.id}">Fill</button>
          <button class="deleteComicBtn" data-id="${c.id}" style="background:#b00020;">
            Delete
          </button>
        </td>
      `;

      tbody.appendChild(tr);
    });

    $("listMsg").textContent = "";
  } catch (err) {
    console.error(err);
    $("listMsg").textContent = "Failed to load comics";
  }
}

async function loadComicOptions() {
  const select = $("u_comic_id");
  const preferredId = select.value || $("c_id").value.trim();
  const pageSize = 50;

  select.disabled = true;
  select.replaceChildren(new Option("Loading comics...", ""));
  $("uploadMsg").textContent = "";
  $("uploadChBtn").disabled = true;

  try {
    const comics = [];
    for (let from = 0; ; from += pageSize) {
      const params = new URLSearchParams({
        from: String(from),
        to: String(from + pageSize - 1),
      });
      const page = await api(`/api/admin/comics?${params.toString()}`);
      comics.push(...page);
      if (page.length < pageSize) break;
    }

    select.replaceChildren(new Option(
      comics.length ? "Choose a comic..." : "No comics available",
      ""
    ));

    comics.forEach(comic => {
      const title = comic.title?.trim() || "Untitled comic";
      select.add(new Option(`${comic.id} — ${title}`, comic.id));
    });

    select.disabled = comics.length === 0;
    if (comics.some(comic => comic.id === preferredId)) {
      select.value = preferredId;
    }
    $("uploadChBtn").disabled = !select.value;

    if (!comics.length) {
      $("uploadMsg").textContent = "Create a comic before uploading chapters.";
    }
  } catch (err) {
    console.error("Failed to load comics for chapter upload:", err);
    select.replaceChildren(new Option("Could not load comics", ""));
    $("uploadMsg").textContent = "Could not load comics. Refresh the comic list and try again.";
  }
}

let usersPage = 1;
let usersQuery = "";

async function loadUsers() {
  $("usersMsg").textContent = "Loading...";
  $("usersPrevious").disabled = true;
  $("usersNext").disabled = true;

  try {
    const params = new URLSearchParams({
      page: String(usersPage),
      perPage: "20",
      q: usersQuery
    });
    const data = await api(`/api/admin/users?${params.toString()}`);
    const tbody = $("usersTable").querySelector("tbody");
    tbody.innerHTML = "";

    if (!data.items.length) {
      const row = document.createElement("tr");
      const cell = document.createElement("td");
      cell.colSpan = 7;
      cell.textContent = "No user accounts match this search.";
      row.append(cell);
      tbody.append(row);
    } else {
      data.items.forEach(account => {
        const row = document.createElement("tr");
        const registered = account.created
          ? new Date(account.created).toLocaleDateString()
          : "Unknown";
        const values = [
          account.id,
          account.username || "",
          account.email || "",
          account.role,
          account.status,
          registered
        ];

        values.forEach((value, index) => {
          const cell = document.createElement("td");
          if (index === 3) {
            const role = document.createElement("span");
            role.className = account.role === "admin" ? "role-admin" : "role-user";
            role.textContent = value;
            cell.append(role);
          } else {
            cell.textContent = value;
          }
          row.append(cell);
        });

        const actions = document.createElement("td");
        const button = document.createElement("button");
        button.type = "button";
        button.dataset.id = account.id;
        button.dataset.role = account.role;
        button.className = account.role === "admin" ? "revokeAdminBtn" : "promoteAdminBtn";
        button.textContent = account.role === "admin" ? "Revoke admin" : "Make admin";
        actions.append(button);
        row.append(actions);
        tbody.append(row);
      });
    }

    $("usersPageInfo").textContent = `Page ${data.page} of ${data.totalPages}`;
    $("usersPrevious").disabled = data.page <= 1;
    $("usersNext").disabled = data.page >= data.totalPages;
    $("usersMsg").textContent = `${data.totalItems} account${data.totalItems === 1 ? "" : "s"}`;
  } catch (err) {
    console.error(err);
    $("usersMsg").textContent = "Failed to load user accounts";
  }
}

async function changeUserRole(id, currentRole) {
  const newRole = currentRole === "admin" ? "user" : "admin";
  const action = newRole === "admin" ? "promote this account to administrator" : "revoke administrator privileges";
  if (!confirm(`Are you sure you want to ${action}?`)) return;

  try {
    $("usersMsg").textContent = "Saving role...";
    await api(`/api/admin/users/${encodeURIComponent(id)}/role`, {
      method: "POST",
      body: JSON.stringify({ role: newRole })
    });
    $("usersMsg").textContent = newRole === "admin"
      ? "Administrator role granted."
      : "Administrator role revoked.";
    loadUsers();
  } catch (err) {
    console.error(err);
    let message = "Role change failed.";
    try {
      const parsed = JSON.parse(err.message);
      message = parsed.error || message;
    } catch {
      message = err.message || message;
    }
    $("usersMsg").textContent = message;
  }
}

/* =========================
   SAVE COMIC
========================= */
async function handleSaveComic() {
  const payload = {
    id: $("c_id").value.trim(),
    title: $("c_title").value.trim(),
    status: $("c_status").value.trim(),
    author: $("c_author").value.trim(),
    penciller: $("c_penciller").value.trim(),
    source: $("c_source").value.trim(),
    genre: $("c_genre").value.trim(),
    description: $("c_description").value.trim(),
    shortdescription: $("c_shortdescription").value.trim(),
  };

  // For new comics, allow PocketBase to generate the record ID.
  if (!payload.id) {
    delete payload.id;
  }

  try {
    $("comicMsg").textContent = "Saving...";

    const result = await api("/api/admin/comics", {
      method: "POST",
      body: JSON.stringify(payload),
    });

    if (result?.record?.id) {
      $("c_id").value = result.record.id;
      $("comicMsg").textContent = "Saved ✔ (ID set)";
    } else {
      $("comicMsg").textContent = "Saved ✔";
    }

    loadComics();
    loadComicOptions();
  } catch (err) {
    console.error(err);
    $("comicMsg").textContent = "Save failed";
  }
}

/* =========================
   DELETE COMIC
========================= */
async function deleteComic(id) {
  if (!confirm(`Delete comic "${id}"?`)) return;

  try {
    await api(`/api/admin/comics/${id}`, {
      method: "DELETE",
    });

    loadComics();
    loadComicOptions();
  } catch (err) {
    alert("Delete failed");
    console.error(err);
  }
}

async function deleteChapter(comicId, chapterId) {
  if (!confirm(`Delete chapter "${chapterId}" from comic "${comicId}"?`)) return;

  try {
    await api(`/api/admin/comics/${comicId}/chapters/${chapterId}`, {
      method: "DELETE",
    });

    showChaptersPopup(comicId);
    loadComics();
  } catch (err) {
    alert("Delete chapter failed");
    console.error(err);
  }
}

/* =========================
   EVENT DELEGATION
========================= */
document.body.addEventListener("click", (e) => {
  if (e.target.classList.contains("promoteAdminBtn") || e.target.classList.contains("revokeAdminBtn")) {
    changeUserRole(e.target.dataset.id, e.target.dataset.role);
  }

  if (e.target.classList.contains("deleteComicBtn")) {
    deleteComic(e.target.dataset.id);
  }

  if (e.target.classList.contains("fillBtn")) {
    fillComicForm(e.target.dataset.id);
  }

  if (e.target.classList.contains("deleteChapterBtn")) {
    deleteChapter(e.target.dataset.comic, e.target.dataset.chapter);
  }

  if (e.target.closest("#closePopup") || e.target.id === "popup") {
    const popup = document.getElementById("popup");
    if (popup) popup.style.display = "none";
  }

  if (e.target.classList.contains("viewChapters")) {
    e.preventDefault();
    showChaptersPopup(e.target.dataset.id);
  }
});

/* =========================
   FILL FORM
========================= */
async function fillComicForm(id) {
  try {
    const comic = await api(`/api/admin/comics/${id}`);

    $("c_id").value = comic.id || "";
    $("c_title").value = comic.title || "";
    $("c_status").value = comic.status || "";
    $("c_author").value = comic.author || "";
    $("c_penciller").value = comic.penciller || "";
    $("c_source").value = comic.source || "";
    $("c_genre").value = comic.genre || "";
    $("c_description").value = comic.description || "";
    $("c_shortdescription").value = comic.shortdescription || "";

    $("comicMsg").textContent = "Loaded ✔";
  } catch (err) {
    console.error(err);
    $("comicMsg").textContent = "Load failed";
  }
}

/* =========================
   CHAPTER POPUP
========================= */
async function showChaptersPopup(id) {
  try {
    const comic = await api(`/api/admin/comics/${id}`);

    const ul = $("chapterList");
    ul.innerHTML = "";
    $("popupTitle").textContent = `Chapters for ${comic.title || id}`;

    (comic.chapters || []).forEach((ch) => {
      const li = document.createElement("li");
      li.innerHTML = `
        <span>${ch.id} - ${ch.title || "No title"}</span>
        <button data-comic="${id}" data-chapter="${ch.id}" class="deleteChapterBtn">
          Delete
        </button>
      `;
      ul.appendChild(li);
    });

    const popup = document.getElementById("popup");
    if (popup) popup.style.display = "flex";
  } catch (err) {
    console.error(err);
  }
}

async function handleUploadChapters() {
  const comicId = $("u_comic_id").value;
  const files = $("cbzFiles").files;
  const meta = $("chaptersMeta").value.trim();
  const resultEl = $("uploadResults");

  if (!comicId) {
    $("uploadMsg").textContent = "Select a comic first.";
    return;
  }

  if (!files.length) {
    $("uploadMsg").textContent = "Select at least one CBZ file.";
    return;
  }

  const formData = new FormData();
  formData.append("comic_id", comicId);

  if (meta) {
    formData.append("chaptersMeta", meta);
  }

  for (const file of files) {
    formData.append("chapters", file, file.name);
  }

  try {
    $("uploadMsg").textContent = "Uploading...";
    resultEl.textContent = "";

    const res = await fetch("/api/admin/chapters/upload", {
      method: "POST",
      body: formData,
      credentials: "include",
    });

    const data = await res.json();
    if (!res.ok) {
      throw new Error(data?.error || JSON.stringify(data));
    }

    $("uploadMsg").textContent = "Upload complete.";
    resultEl.textContent = JSON.stringify(data.results, null, 2);
    loadComics();
  } catch (err) {
    console.error(err);
    $("uploadMsg").textContent = "Upload failed.";
    resultEl.textContent = err.message;
  }
}

async function handleUploadCover() {
  const comicId = $("c_id").value.trim();
  const file = $("coverFile").files[0];

  if (!comicId) {
    $("coverMsg").textContent = "Comic ID is required to upload a cover.";
    return;
  }

  if (!file) {
    $("coverMsg").textContent = "Select a cover image first.";
    return;
  }

  const formData = new FormData();
  formData.append("cover", file, file.name);

  try {
    $("coverMsg").textContent = "Uploading cover...";

    const res = await fetch(`/api/admin/comics/${comicId}/cover`, {
      method: "POST",
      body: formData,
      credentials: "include",
    });

    const data = await res.json();
    if (!res.ok) {
      throw new Error(data?.error || JSON.stringify(data));
    }

    $("coverMsg").textContent = "Cover uploaded successfully.";
    loadComics();
  } catch (err) {
    console.error(err);
    $("coverMsg").textContent = "Cover upload failed.";
  }
}

/* =========================
   INIT
========================= */
window.addEventListener("DOMContentLoaded", async () => {
  await checkAuth();

  loadComics();
  loadComicOptions();
  loadUsers();

  $("uploadXmlBtn").addEventListener("click", async () => {
    const file = $("xmlFile").files[0];
    const message = $("xmlMsg");
    if (!file) {
      message.textContent = "Choose an XML file first.";
      return;
    }

    try {
      const xml = new DOMParser().parseFromString(await file.text(), "application/xml");
      if (xml.querySelector("parsererror") || xml.documentElement.tagName !== "comic") {
        throw new Error("This file is not valid Fantomixx comic metadata XML.");
      }

      [
        ["id", "c_id"],
        ["title", "c_title"],
        ["status", "c_status"],
        ["author", "c_author"],
        ["penciller", "c_penciller"],
        ["source", "c_source"],
        ["genre", "c_genre"],
        ["description", "c_description"],
        ["shortdescription", "c_shortdescription"],
      ].forEach(([tag, field]) => {
        $(field).value = xml.querySelector(tag)?.textContent.trim() || "";
      });

      message.textContent = "Metadata loaded. Review it before saving.";
    } catch (err) {
      console.error("Could not load comic metadata XML:", err);
      message.textContent = err.message || "Could not read this XML file.";
    }
  });

  $("downloadXmlTemplate").addEventListener("click", () => {
    const template = `<?xml version="1.0" encoding="UTF-8"?>
<comic>
  <id></id>
  <title></title>
  <status></status>
  <author></author>
  <penciller></penciller>
  <source></source>
  <genre></genre>
  <description></description>
  <shortdescription></shortdescription>
</comic>
`;
    const url = URL.createObjectURL(new Blob([template], { type: "application/xml" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "comic_metadata_template.xml";
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    $("xmlMsg").textContent = "XML template downloaded.";
  });

  $("saveComic").addEventListener("click", handleSaveComic);
  $("refreshList").addEventListener("click", () => {
    loadComics();
    loadComicOptions();
  });
  $("u_comic_id").addEventListener("change", () => {
    $("uploadChBtn").disabled = !$("u_comic_id").value;
  });
  $("uploadChBtn").addEventListener("click", handleUploadChapters);
  $("uploadCoverBtn").addEventListener("click", handleUploadCover);
  $("refreshUsers").addEventListener("click", loadUsers);

  let userSearchTimer;
  $("userSearch").addEventListener("input", event => {
    clearTimeout(userSearchTimer);
    userSearchTimer = setTimeout(() => {
      usersQuery = event.target.value.trim();
      usersPage = 1;
      loadUsers();
    }, 250);
  });

  $("usersPrevious").addEventListener("click", () => {
    if (usersPage > 1) {
      usersPage -= 1;
      loadUsers();
    }
  });

  $("usersNext").addEventListener("click", () => {
    usersPage += 1;
    loadUsers();
  });

  $("logoutBtn").addEventListener("click", async () => {
    await fetch("/api/admin/logout", {
      method: "POST",
      credentials: "include",
    });

    window.location.href = "/admin-login";
  });
});