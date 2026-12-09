/// <reference path="../pb_data/types.d.ts" />

migrate((app) => {
  const comics = app.findCollectionByNameOrId("comics");
  comics.createRule = null;
  comics.updateRule = null;
  comics.deleteRule = null;
  app.save(comics);

  const chapters = app.findCollectionByNameOrId("chapters");
  chapters.createRule = null;
  chapters.updateRule = null;
  chapters.deleteRule = null;
  return app.save(chapters);
}, (app) => {
  const comics = app.findCollectionByNameOrId("comics");
  comics.createRule = "@request.auth.id != \"\"";
  comics.updateRule = "@request.auth.id != \"\"";
  comics.deleteRule = "@request.auth.id != \"\"";
  app.save(comics);

  const chapters = app.findCollectionByNameOrId("chapters");
  chapters.createRule = "";
  chapters.updateRule = "";
  chapters.deleteRule = "";
  return app.save(chapters);
});
