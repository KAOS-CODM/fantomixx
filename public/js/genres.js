document.addEventListener("DOMContentLoaded", async () => {
  const container = document.getElementById("genres-container");
  try {
    const response = await fetch(`${API_BASE_URL}/genres`);
    if (!response.ok) throw new Error(`Genre request failed (${response.status})`);
    const genreMap = await response.json();
    const names = Object.keys(genreMap).sort((a, b) => a.localeCompare(b));

    if (!names.length) {
      window.FantomixxUI.showState(container, "Genres will appear when comics are added.");
      return;
    }

    container.replaceChildren();
    names.forEach(name => {
      const link = document.createElement("a");
      link.className = "genre-card";
      link.href = `/genre?name=${encodeURIComponent(name)}`;
      link.textContent = name;
      container.append(link);
    });
  } catch (error) {
    console.error("Could not load genres:", error);
    window.FantomixxUI.showState(container, "Genres could not be loaded. Please try again later.", "error");
  }
});
