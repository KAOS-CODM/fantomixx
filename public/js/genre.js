document.addEventListener("DOMContentLoaded", async () => {
  const params = new URLSearchParams(window.location.search);
  const genreName = params.get("name");
  const title = document.getElementById("genre-title");
  const list = document.getElementById("genre-comic-list");
  const pageTitle = document.getElementById("genre-page-title");

  if (!genreName) {
    title.textContent = "Choose a genre";
    window.FantomixxUI.showState(list, "Browse genres to find a comic that fits your mood.");
    return;
  }
  title.textContent = genreName;
  document.title = `${genreName} Comics - Fantomixx`;
  if (pageTitle) pageTitle.textContent = `${genreName} comics`;

  let comics = [];
  const render = (query = "") => {
    const matches = comics.filter(comic =>
      `${comic.title || ""} ${comic.genre || ""}`.toLowerCase().includes(query.toLowerCase())
    );
    if (!matches.length) {
      window.FantomixxUI.showState(
        list,
        query ? "No comics match that search in this genre." : "No comics have been added to this genre yet."
      );
      return;
    }
    list.replaceChildren(...matches.map(comic => window.FantomixxUI.makeComicCard(comic)));
  };

  document.addEventListener("fantomixx:search", event => render(event.detail.query));

  try {
    const response = await fetch(`${API_BASE_URL}/genres`);
    if (!response.ok) throw new Error(`Genre request failed (${response.status})`);
    const genreMap = await response.json();
    const found = Object.keys(genreMap).find(name => name.toLowerCase() === genreName.toLowerCase());
    comics = found ? genreMap[found] : [];
    render();
  } catch (error) {
    console.error("Could not load genre comics:", error);
    window.FantomixxUI.showState(list, "Comics in this genre could not be loaded.", "error");
  }
});
