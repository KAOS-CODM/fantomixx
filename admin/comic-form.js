/* Comic create/edit page (Admin 2.0 Phase 2). Migrates the legacy comic
 * form, XML import/template, and cover upload verbatim onto the shared
 * shell API helper. Payloads match the legacy contracts exactly. */
const $ = (id) => document.getElementById(id);

let editingId = null;
let saving = false;
let coverUploading = false;
let coverPreviewUrl = null;

const FIELD_IDS = ["c_id", "c_title", "c_status", "c_author", "c_penciller", "c_source", "c_genre", "c_description", "c_shortdescription"];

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

function setCoverPreview(url) {
  const img = $("coverPreview");
  if (!img) return;
  if (url) {
    img.src = url;
    img.hidden = false;
  } else {
    img.hidden = true;
    img.removeAttribute("src");
  }
}

function enterEditMode(comic) {
  editingId = comic.id;
  $("c_id").value = comic.id;
  $("c_id").readOnly = true;
  $("comicFormTitle").textContent = "Edit comic";
  $("comicFormSubtitle").textContent = "Update the comic details below. The comic ID is locked while editing.";
  $("uploadCoverBtn").disabled = false;
  setCoverPreview(coverUrlFor(comic));
}

function fillComicForm(comic) {
  $("c_id").value = comic.id || "";
  $("c_title").value = comic.title || "";
  $("c_status").value = comic.status || "";
  $("c_author").value = comic.author || "";
  $("c_penciller").value = comic.penciller || "";
  $("c_source").value = comic.source || "";
  $("c_genre").value = comic.genre || "";
  $("c_description").value = comic.description || "";
  $("c_shortdescription").value = comic.shortdescription || "";
  if (comic.id) enterEditMode(comic);
}

async function handleSaveComic(event) {
  if (event) event.preventDefault();
  if (saving) return;
  const shell = window.FantomixxAdminShell;
  const payload = {
    id: $("c_id").value.trim(),
    title: $("c_title").value.trim(),
    status: $("c_status").value.trim(),
    author: $("c_author").value.trim(),
    penciller: $("c_penciller").value.trim(),
    source: $("c_source").value.trim(),
    genre: $("c_genre").value.trim(),
    description: $("c_description").value.trim(),
    shortdescription: $("c_shortdescription").value.trim()
  };
  if (!payload.id) delete payload.id;
  const button = $("saveComic");
  saving = true;
  button.disabled = true;
  $("comicMsg").textContent = "Saving…";
  try {
    const result = await shell.api("/api/admin/comics", { method: "POST", body: JSON.stringify(payload) });
    $("comicMsg").textContent = "Saved.";
    const record = result?.record;
    if (record?.id && record.id !== editingId) {
      enterEditMode(record);
    }
  } catch (error) {
    if (error?.status === 401) return; // shell is redirecting to login
    $("comicMsg").textContent = "Save failed.";
  } finally {
    saving = false;
    button.disabled = false;
  }
}

async function handleUploadCover() {
  if (coverUploading) return;
  const comicId = $("c_id").value.trim();
  const file = $("coverFile").files[0];
  const message = $("coverMsg");
  if (!comicId) {
    message.textContent = "Save the comic first, then upload a cover.";
    return;
  }
  if (!file) {
    message.textContent = "Select a cover image first.";
    return;
  }
  const formData = new FormData();
  formData.append("cover", file, file.name);
  const button = $("uploadCoverBtn");
  coverUploading = true;
  button.disabled = true;
  message.textContent = "Uploading cover…";
  try {
    const data = await window.FantomixxAdminShell.api(`/api/admin/comics/${encodeURIComponent(comicId)}/cover`, {
      method: "POST",
      body: formData
    });
    if (data.coverUrl) setCoverPreview(data.coverUrl);
    message.textContent = "Cover uploaded successfully.";
  } catch (error) {
    if (error?.status === 401) return;
    message.textContent = "Cover upload failed.";
  } finally {
    coverUploading = false;
    button.disabled = false;
  }
}

function revokeCoverPreviewUrl() {
  if (coverPreviewUrl) {
    URL.revokeObjectURL(coverPreviewUrl);
    coverPreviewUrl = null;
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  const shell = window.FantomixxAdminShell;

  $("uploadXmlBtn")?.addEventListener("click", async () => {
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
        ["shortdescription", "c_shortdescription"]
      ].forEach(([tag, field]) => {
        $(field).value = xml.querySelector(tag)?.textContent.trim() || "";
      });
      message.textContent = "Metadata loaded. Review it before saving.";
    } catch (error) {
      message.textContent = error.message || "Could not read this XML file.";
    }
  });

  $("downloadXmlTemplate")?.addEventListener("click", () => {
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

  $("comicForm")?.addEventListener("submit", handleSaveComic);
  $("uploadCoverBtn")?.addEventListener("click", handleUploadCover);
  $("coverFile")?.addEventListener("change", () => {
    revokeCoverPreviewUrl();
    const file = $("coverFile").files[0];
    if (file) {
      coverPreviewUrl = URL.createObjectURL(file);
      setCoverPreview(coverPreviewUrl);
    }
  });
  window.addEventListener("pagehide", revokeCoverPreviewUrl);

  const requestedId = new URLSearchParams(window.location.search).get("id");
  if (!requestedId) return;
  if (!/^[A-Za-z0-9_-]+$/.test(requestedId)) {
    $("comicMsg").textContent = "Invalid comic link.";
    $("saveComic").disabled = true;
    $("uploadCoverBtn").disabled = true;
    return;
  }
  $("comicMsg").textContent = "Loading…";
  try {
    const comic = await shell.api(`/api/admin/comics/${encodeURIComponent(requestedId)}`);
    fillComicForm(comic);
    $("comicMsg").textContent = "";
  } catch (error) {
    if (error?.status === 401) return;
    $("comicMsg").textContent = "Could not load this comic.";
    $("saveComic").disabled = true;
    $("uploadCoverBtn").disabled = true;
  }
});
