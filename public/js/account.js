document.addEventListener("DOMContentLoaded", async () => {
  const listType = document.body.dataset.accountList;
  const api = async (path, options = {}) => {
    const response = await fetch(`/api${path}`, {
      credentials: "same-origin",
      cache: "no-store",
      ...options,
      headers: {
        ...(options.headers || {}),
        ...(options.body ? { "Content-Type": "application/json" } : {})
      }
    });
    const data = await response.json().catch(() => ({}));
    if (response.status === 401) {
      const current = `${location.pathname}${location.search}`;
      location.assign(`/login?next=${encodeURIComponent(current)}`);
      throw new Error("Please sign in to continue.");
    }
    if (!response.ok) throw new Error(data.error || "The request could not be completed.");
    return data;
  };

  if (listType) {
    const container = document.getElementById("account-comics");
    try {
      const endpoint = listType === "favorites" ? "/account/favorites" : "/account/library";
      const data = await api(endpoint);
      if (!data.items.length) {
        const empty = document.createElement("div");
        empty.className = "status-message";
        const message = document.createElement("p");
        message.textContent = listType === "favorites"
          ? "Your favorites will live here. Mark a comic as a favorite while browsing."
          : "Your reading list is empty. Add a comic from the library to save it for later.";
        const browse = document.createElement("a");
        browse.className = "button button--quiet";
        browse.href = "/comic";
        browse.textContent = "Browse comics";
        empty.append(message, browse);
        container.replaceChildren(empty);
        return;
      }

      const cards = data.items.map(item => {
        const card = window.FantomixxUI.makeComicCard(item.comic);
        if (item.created) {
          const date = document.createElement("time");
          date.className = "account-item-date";
          date.dateTime = item.created;
          date.textContent = `Added ${new Date(item.created).toLocaleDateString()}`;
          card.append(date);
        }
        return card;
      });
      container.replaceChildren(...cards);
    } catch (error) {
      console.error("Could not load saved comics:", error);
      window.FantomixxUI.showState(container, error.message || "Your saved comics could not be loaded.", "error");
    }
  }

  if (document.body.dataset.accountPage === "profile") {
    const form = document.getElementById("account-profile-form");
    const message = document.getElementById("account-message");
    try {
      const profile = await api("/account/profile");
      document.getElementById("account-email").textContent = profile.email || "Not available";
      document.getElementById("account-role").textContent = profile.role === "admin" ? "Administrator" : "Reader";
      document.getElementById("account-created").textContent = profile.created
        ? new Date(profile.created).toLocaleDateString()
        : "Not available";

      if (profile.collection === "users") {
        document.getElementById("account-name").value = profile.name || "";
        form.addEventListener("submit", async event => {
          event.preventDefault();
          if (!form.reportValidity()) return;
          const button = form.querySelector('button[type="submit"]');
          button.disabled = true;
          message.textContent = "Saving…";
          try {
            const updated = await api("/account/profile", {
              method: "PATCH",
              body: JSON.stringify({ name: document.getElementById("account-name").value.trim() })
            });
            document.getElementById("account-name").value = updated.name;
            message.textContent = "Profile saved.";
          } catch (error) {
            message.textContent = error.message;
          } finally {
            button.disabled = false;
          }
        });
      } else {
        form.hidden = true;
        document.getElementById("account-admin-note").hidden = false;
      }
    } catch (error) {
      console.error("Could not load account profile:", error);
      message.textContent = error.message || "Your profile could not be loaded.";
    }

    document.getElementById("account-logout").addEventListener("click", async event => {
      const button = event.currentTarget;
      button.disabled = true;
      try {
        const response = await fetch("/api/auth/logout", {
          method: "POST",
          credentials: "same-origin"
        });
        if (!response.ok) throw new Error("Could not sign out. Please try again.");
        location.assign("/index");
      } catch (error) {
        button.disabled = false;
        message.textContent = error.message;
      }
    });
  }
});
