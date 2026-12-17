/* Users page (Admin 2.0 handover). Migrates the legacy user listing,
 * search, pagination, and promote/demote controls onto the shared shell.
 * All authorization and safeguards remain backend-enforced. */
const $ = (id) => document.getElementById(id);

let usersPage = 1;
let usersQuery = "";
const roleChangeInFlight = new Set();

async function loadUsers() {
  const shell = window.FantomixxAdminShell;
  if (!shell) return;
  $("usersMsg").textContent = "Loading...";
  $("usersPrevious").disabled = true;
  $("usersNext").disabled = true;

  try {
    const params = new URLSearchParams({
      page: String(usersPage),
      perPage: "20",
      q: usersQuery
    });
    const data = await shell.api(`/api/admin/users?${params.toString()}`);
    const tbody = $("usersTableBody");
    tbody.replaceChildren();

    if (!data.items.length) {
      const row = document.createElement("tr");
      const cell = document.createElement("td");
      cell.colSpan = 7;
      cell.textContent = "No user accounts match this search.";
      row.append(cell);
      tbody.append(row);
    } else {
      data.items.forEach((account) => {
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
        button.className = account.role === "admin" ? "revokeAdminBtn" : "promoteAdminBtn";
        button.textContent = account.role === "admin" ? "Revoke admin" : "Make admin";
        button.disabled = roleChangeInFlight.has(account.id);
        button.addEventListener("click", () => { changeUserRole(account, button); });
        actions.append(button);
        row.append(actions);
        tbody.append(row);
      });
    }

    $("usersPageInfo").textContent = `Page ${data.page} of ${data.totalPages}`;
    $("usersPrevious").disabled = data.page <= 1;
    $("usersNext").disabled = data.page >= data.totalPages;
    $("usersMsg").textContent = `${data.totalItems} account${data.totalItems === 1 ? "" : "s"}`;
  } catch (error) {
    if (error?.status === 401) return; // shell is redirecting to login
    console.error(error);
    $("usersMsg").textContent = "Failed to load user accounts";
  }
}

async function changeUserRole(account, button) {
  const id = account.id;
  const currentRole = account.role;
  if (roleChangeInFlight.has(id)) return;
  const newRole = currentRole === "admin" ? "user" : "admin";
  const action = newRole === "admin" ? "promote this account to administrator" : "revoke administrator privileges";
  if (!confirm(`Are you sure you want to ${action}?`)) return;

  roleChangeInFlight.add(id);
  if (button) button.disabled = true;
  try {
    $("usersMsg").textContent = "Saving role...";
    await window.FantomixxAdminShell.api(`/api/admin/users/${encodeURIComponent(id)}/role`, {
      method: "POST",
      body: JSON.stringify({ role: newRole })
    });
    $("usersMsg").textContent = newRole === "admin"
      ? "Administrator role granted."
      : "Administrator role revoked.";
    await loadUsers();
  } catch (error) {
    if (error?.status === 401) return;
    let message = "Role change failed.";
    try {
      const parsed = JSON.parse(error.message);
      message = parsed.error || message;
    } catch {
      message = error.message || message;
    }
    $("usersMsg").textContent = message;
    if (button) button.disabled = false;
  } finally {
    roleChangeInFlight.delete(id);
  }
}

document.addEventListener("DOMContentLoaded", () => {
  $("refreshUsers")?.addEventListener("click", loadUsers);
  let userSearchTimer;
  $("userSearch")?.addEventListener("input", (event) => {
    clearTimeout(userSearchTimer);
    userSearchTimer = setTimeout(() => {
      usersQuery = event.target.value.trim();
      usersPage = 1;
      loadUsers();
    }, 250);
  });
  $("usersPrevious")?.addEventListener("click", () => {
    if (usersPage > 1) {
      usersPage -= 1;
      loadUsers();
    }
  });
  $("usersNext")?.addEventListener("click", () => {
    usersPage += 1;
    loadUsers();
  });
  loadUsers();
});
