/// <reference path="../pb_data/types.d.ts" />

migrate((app) => {
  const users = app.findCollectionByNameOrId("users");

  users.fields.add(new Field({
    "autogeneratePattern": "",
    "help": "Administrative role for Fantomixx",
    "hidden": false,
    "id": "text_role_178000",
    "max": 20,
    "min": 0,
    "name": "role",
    "pattern": "",
    "presentable": false,
    "primaryKey": false,
    "required": false,
    "system": false,
    "type": "text"
  }));

  users.fields.add(new Field({
    "help": "Whether this account can authenticate",
    "hidden": false,
    "id": "bool_active_178000",
    "name": "active",
    "presentable": false,
    "required": false,
    "system": false,
    "type": "bool"
  }));

  app.save(users);

  const audit = new Collection({
    "createRule": null,
    "deleteRule": null,
    "fields": [
      {
        "autogeneratePattern": "[a-z0-9]{15}",
        "help": "",
        "hidden": false,
        "id": "text3208210256",
        "max": 15,
        "min": 15,
        "name": "id",
        "pattern": "^[a-z0-9]+$",
        "presentable": false,
        "primaryKey": true,
        "required": true,
        "system": true,
        "type": "text"
      },
      {
        "name": "acting_id",
        "type": "text",
        "required": true,
        "max": 15
      },
      {
        "name": "affected_id",
        "type": "text",
        "required": true,
        "max": 15
      },
      {
        "name": "previous_role",
        "type": "text",
        "required": true,
        "max": 20
      },
      {
        "name": "new_role",
        "type": "text",
        "required": true,
        "max": 20
      },
      {
        "hidden": false,
        "id": "autodate2990389176",
        "name": "created",
        "onCreate": true,
        "onUpdate": false,
        "presentable": false,
        "system": false,
        "type": "autodate"
      },
      {
        "hidden": false,
        "id": "autodate3332085495",
        "name": "updated",
        "onCreate": true,
        "onUpdate": true,
        "presentable": false,
        "system": false,
        "type": "autodate"
      }
    ],
    "id": "pbc_role_audit",
    "indexes": [],
    "listRule": null,
    "name": "role_audit",
    "system": false,
    "type": "base",
    "updateRule": null,
    "viewRule": null
  });

  return app.save(audit);
}, (app) => {
  const audit = app.findCollectionByNameOrId("role_audit");
  if (audit) app.delete(audit);

  const users = app.findCollectionByNameOrId("users");
  users.fields.removeByName("role");
  users.fields.removeByName("active");
  return app.save(users);
});
