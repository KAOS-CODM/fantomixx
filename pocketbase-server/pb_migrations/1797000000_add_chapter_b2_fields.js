/// <reference path="../pb_data/types.d.ts" />

// Additive, backward-compatible B2 media references for chapters.
// Existing PocketBase-backed chapters keep cbz_url and have
// storage_provider unset/empty; B2-backed chapters set these fields only
// after their media has been uploaded and independently verified.
// Down-migration removes the fields (run it only if no B2-backed
// chapters you care about reference them).
migrate((app) => {
  const chapters = app.findCollectionByNameOrId("pbc_2272205672");

  chapters.fields.add(new Field({
    "help": "",
    "hidden": false,
    "id": "select_chapters_storage_provider",
    "maxSelect": 1,
    "name": "storage_provider",
    "presentable": false,
    "required": false,
    "system": false,
    "type": "select",
    "values": [
      "pocketbase",
      "b2"
    ]
  }));

  chapters.fields.add(new Field({
    "autogeneratePattern": "",
    "help": "",
    "hidden": false,
    "id": "text_chapters_b2_bucket",
    "max": 0,
    "min": 0,
    "name": "b2_bucket",
    "pattern": "",
    "presentable": false,
    "primaryKey": false,
    "required": false,
    "system": false,
    "type": "text"
  }));

  chapters.fields.add(new Field({
    "autogeneratePattern": "",
    "help": "",
    "hidden": false,
    "id": "text_chapters_b2_prefix",
    "max": 0,
    "min": 0,
    "name": "b2_prefix",
    "pattern": "",
    "presentable": false,
    "primaryKey": false,
    "required": false,
    "system": false,
    "type": "text"
  }));

  chapters.fields.add(new Field({
    "autogeneratePattern": "",
    "help": "",
    "hidden": false,
    "id": "text_chapters_b2_original_key",
    "max": 0,
    "min": 0,
    "name": "b2_original_key",
    "pattern": "",
    "presentable": false,
    "primaryKey": false,
    "required": false,
    "system": false,
    "type": "text"
  }));

  chapters.fields.add(new Field({
    "autogeneratePattern": "",
    "help": "",
    "hidden": false,
    "id": "text_chapters_b2_original_sha256",
    "max": 0,
    "min": 0,
    "name": "b2_original_sha256",
    "pattern": "",
    "presentable": false,
    "primaryKey": false,
    "required": false,
    "system": false,
    "type": "text"
  }));

  chapters.fields.add(new Field({
    "autogeneratePattern": "",
    "help": "",
    "hidden": false,
    "id": "text_chapters_b2_manifest_key",
    "max": 0,
    "min": 0,
    "name": "b2_manifest_key",
    "pattern": "",
    "presentable": false,
    "primaryKey": false,
    "required": false,
    "system": false,
    "type": "text"
  }));

  chapters.fields.add(new Field({
    "help": "",
    "hidden": false,
    "id": "number_chapters_b2_page_count",
    "max": null,
    "min": null,
    "name": "b2_page_count",
    "onlyInt": true,
    "presentable": false,
    "required": false,
    "system": false,
    "type": "number"
  }));

  chapters.fields.add(new Field({
    "help": "",
    "hidden": false,
    "id": "number_chapters_b2_version",
    "max": null,
    "min": null,
    "name": "b2_version",
    "onlyInt": true,
    "presentable": false,
    "required": false,
    "system": false,
    "type": "number"
  }));

  return app.save(chapters);
}, (app) => {
  const chapters = app.findCollectionByNameOrId("pbc_2272205672");
  for (const name of [
    "b2_version",
    "b2_page_count",
    "b2_manifest_key",
    "b2_original_sha256",
    "b2_original_key",
    "b2_prefix",
    "b2_bucket",
    "storage_provider"
  ]) {
    chapters.fields.removeByName(name);
  }
  return app.save(chapters);
});
