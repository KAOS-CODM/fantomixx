/* Dashboard page module (Phase 1 shell). Data comes only from the existing
 * admin comics endpoint (items only, no totals) — nothing is fabricated:
 * the summary reports exactly what was returned. */
const $ = (id) => document.getElementById(id);

async function initDashboard() {
  const status = $("dashboardStatus");
  const recent = $("dashboardRecent");
  const shell = window.FantomixxAdminShell;
  if (!shell || !status) return;
  try {
    const data = await shell.api("/api/admin/comics?from=0&to=49");
    const items = Array.isArray(data) ? data : (data.items || []);
    if (!items.length) {
      status.textContent = "No comics yet. Create one in the legacy admin to get started.";
      return;
    }
    status.textContent = items.length >= 50
      ? "Showing first 50 comics (more may exist — open the legacy admin for the full list)."
      : `Showing ${items.length} comic${items.length === 1 ? "" : "s"}.`;
    if (recent) {
      for (const comic of items.slice(0, 5)) {
        const li = document.createElement("li");
        const title = document.createElement("span");
        title.textContent = comic.title || "Untitled comic";
        const chip = document.createElement("span");
        chip.className = "dashboard-status-chip";
        chip.textContent = comic.status || "";
        li.append(title, chip);
        recent.append(li);
      }
    }
  } catch (error) {
    if (error?.status === 401) return; // shell is redirecting to login
    status.textContent = "Could not load the library summary.";
  }
}

initDashboard();
