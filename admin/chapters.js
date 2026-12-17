/* Chapters page (Admin 2.0 handover). Migrates the legacy chapter list,
 * deletion, CBZ upload (both storage modes), and R2 ordering preview onto
 * the shared shell. Upload/preview requests keep the exact legacy fields,
 * endpoints, and response handling; preview remains advisory and page
 * order always follows ZIP central-directory order. */
const $ = (id) => document.getElementById(id);

let previewInFlight = false;
let previewObjectUrls = [];
let loadedChapters = [];
let selectedComic = null;
const deleteInFlight = new Set();

function revokePreviewUrls() {
  previewObjectUrls.forEach((url) => URL.revokeObjectURL(url));
  previewObjectUrls = [];
}

function clearPreviewResults() {
  revokePreviewUrls();
  $("previewResults").replaceChildren();
  $("previewMsg").textContent = "";
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB"];
  let value = bytes;
  let unit = -1;
  do {
    value /= 1024;
    unit += 1;
  } while (value >= 1024 && unit < units.length - 1);
  return `${value.toFixed(value >= 10 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function storageLabel(chapter) {
  if (chapter.storage_provider === "b2") {
    return chapter.b2_page_count ? `B2 · ${chapter.b2_page_count} pages` : "B2";
  }
  if (chapter.cbz_url) return "PocketBase";
  return "Unknown";
}

function renderChapters() {
  const tbody = $("chaptersTableBody");
  const status = $("chaptersMsg");
  if (!tbody) return;
  tbody.replaceChildren();
  if (!selectedComic) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 5;
    cell.textContent = "Select a comic to see its chapters.";
    row.append(cell);
    tbody.append(row);
    return;
  }
  if (!loadedChapters.length) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 5;
    cell.textContent = "No chapters yet for this comic.";
    row.append(cell);
    tbody.append(row);
    return;
  }
  if (status) status.textContent = "";
  for (const chapter of loadedChapters) {
    const row = document.createElement("tr");

    const orderCell = document.createElement("td");
    orderCell.textContent = chapter.order ?? "—";
    row.append(orderCell);

    const titleCell = document.createElement("td");
    const title = document.createElement("span");
    title.textContent = chapter.title || `Chapter ${chapter.order ?? ""}`;
    const idLine = document.createElement("small");
    idLine.className = "comics-id-small";
    idLine.textContent = chapter.id;
    titleCell.append(title, idLine);
    row.append(titleCell);

    const storageCell = document.createElement("td");
    const badge = document.createElement("span");
    badge.className = chapter.storage_provider === "b2" ? "storage-badge storage-b2" : "storage-badge storage-legacy";
    badge.textContent = storageLabel(chapter);
    storageCell.append(badge);
    row.append(storageCell);

    const pagesCell = document.createElement("td");
    pagesCell.textContent = chapter.b2_page_count ?? "—";
    row.append(pagesCell);

    const actionsCell = document.createElement("td");
    const deleteBtn = document.createElement("button");
    deleteBtn.type = "button";
    deleteBtn.className = "delete-chapter-btn";
    deleteBtn.textContent = "Delete";
    deleteBtn.disabled = deleteInFlight.has(chapter.id);
    deleteBtn.addEventListener("click", () => { deleteChapter(chapter, deleteBtn); });
    actionsCell.append(deleteBtn);
    row.append(actionsCell);

    tbody.append(row);
  }
}

async function loadChapters(comicId) {
  const status = $("chaptersMsg");
  if (!comicId) {
    selectedComic = null;
    loadedChapters = [];
    renderChapters();
    return;
  }
  if (status) status.textContent = "Loading…";
  try {
    const comic = await window.FantomixxAdminShell.api(`/api/admin/comics/${encodeURIComponent(comicId)}`);
    selectedComic = comic;
    loadedChapters = Array.isArray(comic.chapters) ? comic.chapters : [];
    $("selectedComicLabel").textContent = `${comic.title || "Untitled comic"} (${comic.id})`;
    renderChapters();
  } catch (error) {
    if (error?.status === 401) return; // shell is redirecting to login
    selectedComic = null;
    loadedChapters = [];
    renderChapters();
    if (status) status.textContent = "Could not load chapters.";
  }
}

async function deleteChapter(chapter, button) {
  if (!selectedComic || deleteInFlight.has(chapter.id)) return;
  const chapterLabel = chapter.title || `Chapter ${chapter.order ?? ""} (${chapter.id})`;
  if (!confirm(`Delete chapter "${chapterLabel}" from comic "${selectedComic.title || selectedComic.id}" (${selectedComic.id})?`)) return;
  const status = $("chaptersMsg");
  deleteInFlight.add(chapter.id);
  button.disabled = true;
  if (status) status.textContent = "Deleting…";
  try {
    await window.FantomixxAdminShell.api(
      `/api/admin/comics/${encodeURIComponent(selectedComic.id)}/chapters/${encodeURIComponent(chapter.id)}`,
      { method: "DELETE" }
    );
    await loadChapters(selectedComic.id);
    if (status) status.textContent = `Deleted "${chapterLabel}".`;
  } catch (error) {
    if (error?.status === 401) return;
    if (status) status.textContent = "Delete chapter failed.";
    button.disabled = false;
  } finally {
    deleteInFlight.delete(chapter.id);
  }
}

async function loadComicOptions() {
  const select = $("u_comic_id");
  const requested = new URLSearchParams(window.location.search).get("comic") || "";
  const requestedValid = /^[A-Za-z0-9_-]+$/.test(requested) ? requested : "";
  select.disabled = true;
  select.replaceChildren(new Option("Loading comics...", ""));
  $("uploadMsg").textContent = "";
  $("uploadChBtn").disabled = true;
  try {
    const comics = [];
    for (let from = 0; ; from += 50) {
      const params = new URLSearchParams({ from: String(from), to: String(from + 49) });
      const pageItems = await window.FantomixxAdminShell.api(`/api/admin/comics?${params.toString()}`);
      const items = Array.isArray(pageItems) ? pageItems : (pageItems.items || []);
      comics.push(...items);
      if (items.length < 50) break;
    }
    select.replaceChildren(new Option(
      comics.length ? "Choose a comic..." : "No comics available",
      ""
    ));
    comics.forEach((comic) => {
      const title = comic.title?.trim() || "Untitled comic";
      select.add(new Option(`${comic.id} — ${title}`, comic.id));
    });
    select.disabled = comics.length === 0;
    const preferred = comics.find((c) => c.id === requestedValid) ? requestedValid : (comics[0]?.id || "");
    select.value = preferred;
    $("uploadChBtn").disabled = !select.value;
    if (!comics.length) {
      $("uploadMsg").textContent = "Create a comic before uploading chapters.";
      $("selectedComicLabel").textContent = "";
    }
    return preferred;
  } catch (error) {
    if (error?.status === 401) return "";
    select.replaceChildren(new Option("Could not load comics", ""));
    $("uploadMsg").textContent = "Could not load comics. Refresh the page and try again.";
    return "";
  }
}

// Thumbnails are generated locally from the already-selected File via JSZip,
// keyed by the server-returned sourceName. Server order is never derived
// from JSZip enumeration or filenames.
async function buildPreviewThumbnails(file, pages) {
  const byIndex = new Map();
  if (typeof window.JSZip === "undefined") return byIndex;
  try {
    const zip = await window.JSZip.loadAsync(file);
    const entries = new Map();
    zip.forEach((_relativePath, entry) => {
      if (!entry.dir && !entries.has(entry.name)) entries.set(entry.name, entry);
    });
    for (const page of pages) {
      const entry = entries.get(page.sourceName);
      if (!entry) continue;
      try {
        const blob = await entry.async("blob");
        const url = URL.createObjectURL(blob);
        previewObjectUrls.push(url);
        byIndex.set(page.index, url);
      } catch {
        // Metadata preview remains usable without this thumbnail.
      }
    }
  } catch {
    return byIndex;
  }
  return byIndex;
}

async function handlePreviewChapters() {
  if (previewInFlight) return;
  const files = [...$("cbzFiles").files];
  const resultsEl = $("previewResults");
  if (!files.length) {
    $("previewMsg").textContent = "Select at least one CBZ file to preview.";
    return;
  }

  clearPreviewResults();
  previewInFlight = true;
  $("previewChBtn").disabled = true;
  $("uploadChBtn").disabled = true;
  try {
    for (const file of files) {
      const section = document.createElement("section");
      section.className = "preview-section";
      const heading = document.createElement("h3");
      heading.className = "preview-file";
      heading.textContent = file.name;
      section.append(heading);
      const status = document.createElement("p");
      status.className = "preview-status";
      status.setAttribute("role", "status");
      status.textContent = "Inspecting…";
      section.append(status);
      resultsEl.append(section);

      try {
        const formData = new FormData();
        formData.append("chapter", file, file.name);
        const res = await fetch("/api/admin/chapters/preview", {
          method: "POST",
          body: formData,
          credentials: "include",
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data?.error || `Preview failed (${res.status})`);
        }
        const pages = Array.isArray(data.pages) ? data.pages : [];
        const thumbs = await buildPreviewThumbnails(file, pages);
        status.remove();

        const summary = document.createElement("p");
        summary.className = "preview-summary";
        summary.textContent = `${data.pageCount ?? pages.length} pages · ${formatBytes(data.archive?.size)} · ZIP archive order · Reading order: ZIP archive order`;
        section.append(summary);

        if (Array.isArray(data.warnings) && data.warnings.length) {
          const list = document.createElement("ul");
          list.className = "preview-warnings";
          for (const warning of data.warnings) {
            const item = document.createElement("li");
            item.textContent = warning.count > 1 ? `${warning.message} (${warning.count})` : warning.message;
            list.append(item);
          }
          section.append(list);
        } else {
          const ok = document.createElement("p");
          ok.className = "preview-ok";
          ok.textContent = "No ordering anomalies detected.";
          section.append(ok);
        }

        const list = document.createElement("ol");
        list.className = "preview-pages";
        for (const page of pages) {
          const row = document.createElement("li");
          const indexLabel = document.createElement("span");
          indexLabel.className = "preview-index";
          indexLabel.textContent = `#${page.index + 1}`;
          row.append(indexLabel);

          const thumbUrl = thumbs.get(page.index);
          if (thumbUrl) {
            const img = document.createElement("img");
            img.className = "preview-thumb";
            img.src = thumbUrl;
            img.alt = "";
            img.loading = "lazy";
            row.append(img);
          } else {
            const empty = document.createElement("span");
            empty.className = "preview-thumb-empty";
            empty.setAttribute("aria-hidden", "true");
            row.append(empty);
          }

          const name = document.createElement("code");
          name.textContent = page.sourceName;
          const dims = document.createElement("span");
          dims.className = "preview-dims";
          dims.textContent = `${page.width} × ${page.height}`;
          const format = document.createElement("span");
          format.className = "preview-format";
          format.textContent = page.format;
          const size = document.createElement("span");
          size.className = "preview-size";
          size.textContent = formatBytes(page.size);
          row.append(name, dims, format, size);
          list.append(row);
        }
        section.append(list);
      } catch (error) {
        status.className = "preview-error";
        status.setAttribute("role", "alert");
        status.textContent = `Preview failed: ${error.message}`;
      }
    }
    $("previewMsg").textContent = "Preview complete. Uploading uses this same ZIP order.";
  } finally {
    previewInFlight = false;
    $("previewChBtn").disabled = !$("cbzFiles").files.length;
    $("uploadChBtn").disabled = !$("u_comic_id").value;
  }
}

async function handleUploadChapters() {
  if (previewInFlight) {
    $("uploadMsg").textContent = "Wait for the preview to finish.";
    return;
  }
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
    await loadChapters(comicId);
  } catch (err) {
    console.error(err);
    $("uploadMsg").textContent = "Upload failed.";
    resultEl.textContent = err.message;
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  $("uploadChBtn")?.addEventListener("click", handleUploadChapters);
  $("previewChBtn")?.addEventListener("click", handlePreviewChapters);
  $("cbzFiles")?.addEventListener("change", () => {
    clearPreviewResults();
    $("previewChBtn").disabled = !$("cbzFiles").files.length;
  });
  window.addEventListener("pagehide", revokePreviewUrls);
  $("u_comic_id")?.addEventListener("change", () => {
    const comicId = $("u_comic_id").value;
    $("uploadChBtn").disabled = !comicId;
    const url = new URL(window.location.href);
    if (comicId) url.searchParams.set("comic", comicId);
    else url.searchParams.delete("comic");
    window.history.replaceState(null, "", url.toString());
    loadChapters(comicId);
  });

  const selected = await loadComicOptions();
  if (selected) await loadChapters(selected);
});
