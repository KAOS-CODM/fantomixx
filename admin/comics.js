/* Comics list page (Admin 2.0 Phase 2). Uses only the existing
 * GET /api/admin/comics?from&to and DELETE /api/admin/comics/:id contracts
 * through the shared shell API helper. */
const $ = (id) => document.getElementById(id);

const PAGE_SIZE = 50;
let page = 1;
let loadedItems = [];
const deleteInFlight = new Set();

function coverUrlFor(comic) {
  if (comic.cover) {
    return `/api/files/${encodeURIComponent(comic.collectionId || 'pbc_440763926')}/${encodeURIComponent(comic.id)}/${encodeURIComponent(comic.cover)}`;
  }
  if (comic.cover_url) {
    try {
      const url = new URL(comic.cover_url);
      if (url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') return comic.cover_url;
    } catch {
      return null;
    }
  }
  return null;
}

function comicTitle(comic) {
  return typeof comic.title === 'string' && comic.title.trim() ? comic.title.trim() : 'Untitled comic';
}

function renderComics() {
  const tbody = $("comicsTableBody");
  const status = $("comicsStatus");
  if (!tbody) return;
  tbody.replaceChildren();
  const query = ($("comicsSearch")?.value || "").trim().toLowerCase();
  const visible = query
    ? loadedItems.filter((c) => [c.title, c.author, c.id, c.status].join(" ").toLowerCase().includes(query))
    : loadedItems;

  const emptyRow = (text) => {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 5;
    cell.textContent = text;
    row.append(cell);
    tbody.append(row);
  };

  if (!loadedItems.length) {
    emptyRow("No comics yet. Create one to get started.");
    if (status) status.textContent = "";
    return;
  }
  if (!visible.length) {
    emptyRow("No comics on this page match your filter.");
    if (status) status.textContent = "No matches on this page.";
    return;
  }
  if (status) status.textContent = "";

  for (const comic of visible) {
    const row = document.createElement("tr");

    const coverCell = document.createElement("td");
    const coverUrl = coverUrlFor(comic);
    if (coverUrl) {
      const img = document.createElement("img");
      img.className = "comics-cover-thumb";
      img.src = coverUrl;
      img.alt = "";
      img.loading = "lazy";
      img.onerror = () => {
        img.remove();
        const fallback = document.createElement("span");
        fallback.className = "comics-no-cover";
        fallback.textContent = "No cover";
        coverCell.append(fallback);
      };
      coverCell.append(img);
    } else {
      const fallback = document.createElement("span");
      fallback.className = "comics-no-cover";
      fallback.textContent = "No cover";
      coverCell.append(fallback);
    }
    row.append(coverCell);

    const titleCell = document.createElement("td");
    const title = document.createElement("span");
    title.textContent = comicTitle(comic);
    const idLine = document.createElement("small");
    idLine.className = "comics-id-small";
    idLine.textContent = comic.id;
    titleCell.append(title, idLine);
    row.append(titleCell);

    const authorCell = document.createElement("td");
    authorCell.textContent = comic.author || "—";
    row.append(authorCell);

    const statusCell = document.createElement("td");
    statusCell.textContent = comic.status || "—";
    row.append(statusCell);

    const actionsCell = document.createElement("td");
    const editLink = document.createElement("a");
    editLink.href = `/admin/comic-form?id=${encodeURIComponent(comic.id)}`;
    editLink.textContent = "Edit";
    const deleteBtn = document.createElement("button");
    deleteBtn.type = "button";
    deleteBtn.className = "delete-comic-btn";
    deleteBtn.textContent = "Delete";
    deleteBtn.disabled = deleteInFlight.has(comic.id);
    deleteBtn.addEventListener("click", () => { deleteComic(comic, deleteBtn); });
    actionsCell.append(editLink, deleteBtn);
    row.append(actionsCell);

    tbody.append(row);
  }
}

async function loadComicsPage() {
  const status = $("comicsStatus");
  const shell = window.FantomixxAdminShell;
  if (!shell || !status) return;
  status.textContent = "Loading…";
  $("comicsTableBody").replaceChildren();
  const from = (page - 1) * PAGE_SIZE;
  const to = from + PAGE_SIZE - 1;
  try {
    const data = await shell.api(`/api/admin/comics?from=${from}&to=${to}`);
    loadedItems = Array.isArray(data) ? data : (data.items || []);
    renderComics();
    $("comicsPrevBtn").disabled = page <= 1;
    $("comicsNextBtn").disabled = loadedItems.length < PAGE_SIZE;
    $("comicsPageInfo").textContent = `Page ${page}`;
  } catch (error) {
    if (error?.status === 401) return; // shell is redirecting to login
    loadedItems = [];
    renderComics();
    status.textContent = "Could not load comics.";
    $("comicsPrevBtn").disabled = true;
    $("comicsNextBtn").disabled = true;
    $("comicsPageInfo").textContent = "";
  }
}

async function deleteComic(comic, button) {
  if (deleteInFlight.has(comic.id)) return;
  const title = comicTitle(comic);
  if (!confirm(`Delete "${title}" (${comic.id})? This also deletes its chapter records.`)) return;
  const shell = window.FantomixxAdminShell;
  const status = $("comicsStatus");
  deleteInFlight.add(comic.id);
  button.disabled = true;
  if (status) status.textContent = "Deleting…";
  try {
    await shell.api(`/api/admin/comics/${encodeURIComponent(comic.id)}`, { method: "DELETE" });
    if (loadedItems.length <= 1 && page > 1) page -= 1;
    await loadComicsPage();
    if (status) status.textContent = `Deleted "${title}".`;
  } catch (error) {
    if (error?.status === 401) return;
    if (status) status.textContent = "Delete failed.";
    button.disabled = false;
  } finally {
    deleteInFlight.delete(comic.id);
  }
}

document.addEventListener("DOMContentLoaded", () => {
  $("comicsPrevBtn")?.addEventListener("click", () => {
    if (page > 1) { page -= 1; loadComicsPage(); }
  });
  $("comicsNextBtn")?.addEventListener("click", () => {
    page += 1;
    loadComicsPage();
  });
  $("comicsRefreshBtn")?.addEventListener("click", loadComicsPage);
  $("comicsSearch")?.addEventListener("input", renderComics);
  loadComicsPage();
});
