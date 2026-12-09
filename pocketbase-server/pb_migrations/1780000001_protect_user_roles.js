/// <reference path="../pb_data/types.d.ts" />

migrate((app) => {
  const users = app.findCollectionByNameOrId("users");

  const roleIndex = users.fields.findIndex(field => field.name === "role");
  if (roleIndex >= 0) {
    users.fields.addAt(roleIndex, new Field({
      "autogeneratePattern": "",
      "help": "Administrative role. Managed only by Fantomixx administrators.",
      "hidden": true,
      "id": "text_role_178000",
      "max": 20,
      "min": 0,
      "name": "role",
      "pattern": "",
      "presentable": false,
      "primaryKey": false,
      "protected": true,
      "required": false,
      "system": false,
      "type": "text"
    }));
  }

  const activeIndex = users.fields.findIndex(field => field.name === "active");
  if (activeIndex >= 0) {
    users.fields.addAt(activeIndex, new Field({
      "help": "Account status. Managed only by Fantomixx administrators.",
      "hidden": true,
      "id": "bool_active_178000",
      "name": "active",
      "presentable": false,
      "protected": true,
      "required": false,
      "system": false,
      "type": "bool"
    }));
  }

  users.createRule = '';
  users.updateRule = 'id = @request.auth.id';

  return app.save(users);
}, (app) => {
  const users = app.findCollectionByNameOrId("users");
  users.createRule = '';
  users.updateRule = 'id = @request.auth.id';
  return app.save(users);
});
