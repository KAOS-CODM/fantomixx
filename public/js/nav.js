document.addEventListener("DOMContentLoaded", async () => {
  const nav = document.getElementById("dynamic-nav");
  const toggle = document.getElementById("site-nav-toggle");
  if (!nav) return;

  const currentPath = window.location.pathname.replace(/\/$/, "") || "/index";
  const isCurrent = href => {
    const target = new URL(href, window.location.origin).pathname.replace(/\/$/, "") || "/index";
    return target === currentPath || (target === "/index" && currentPath === "/");
  };

  const makeLink = item => {
    const link = document.createElement("a");
    link.href = item.link;
    link.textContent = item.label;
    if (isCurrent(item.link)) link.setAttribute("aria-current", "page");
    link.addEventListener("click", closeMenu);
    return link;
  };

  function closeMenu() {
    nav.classList.remove("is-open");
    toggle?.setAttribute("aria-expanded", "false");
  }

  toggle?.addEventListener("click", () => {
    const open = toggle.getAttribute("aria-expanded") !== "true";
    toggle.setAttribute("aria-expanded", String(open));
    nav.classList.toggle("is-open", open);
  });

  try {
    const [navigationResponse, sessionResponse] = await Promise.all([
      fetch("/api/nav", { credentials: "same-origin" }),
      fetch("/api/auth/session", { credentials: "same-origin", cache: "no-store" })
    ]);
    if (!navigationResponse.ok) {
      throw new Error(`Navigation request failed (${navigationResponse.status})`);
    }

    const items = await navigationResponse.json();
    let account = null;
    if (sessionResponse.ok) {
      const session = await sessionResponse.json();
      account = session.isAuthenticated ? session.user : null;
    } else if (sessionResponse.status !== 401) {
      throw new Error(`Account session request failed (${sessionResponse.status})`);
    }

    items.push(...(account
      ? [
          { label: "My Library", link: "/library" },
          { label: "Favorites", link: "/favorites" },
          { label: "Account", link: "/account" },
          ...(account.role === "admin" ? [{ label: "Admin", link: "/admin" }] : [])
        ]
      : [
          { label: "Log in", link: "/login" },
          { label: "Sign up", link: "/signup" }
        ]));

    const list = document.createElement("ul");
    list.className = "nav-links";

    items.forEach(item => {
      const entry = document.createElement("li");
      if (item.dropdown?.length) {
        const group = document.createElement("details");
        group.className = "nav-group";
        const summary = document.createElement("summary");
        summary.textContent = item.label;
        const children = document.createElement("ul");
        item.dropdown.forEach(subItem => {
          const subEntry = document.createElement("li");
          subEntry.append(makeLink(subItem));
          children.append(subEntry);
        });
        group.append(summary, children);
        entry.append(group);
      } else {
        entry.append(makeLink(item));
      }
      list.append(entry);
    });

    nav.replaceChildren(list);
  } catch (error) {
    console.error("Could not load navigation:", error);
    const message = document.createElement("p");
    message.className = "status-message";
    message.textContent = "Navigation could not be loaded.";
    nav.replaceChildren(message);
  }
});
