/// <reference path="../pb_data/types.d.ts" />

migrate((app) => {
  const users = app.findCollectionByNameOrId("users");
  for (const name of ["role", "active"]) {
    const field = users.fields.find(item => item.name === name);
    if (field) {
      field.hidden = true;
      field.protected = true;
    }
  }
  users.createRule = "";
  users.updateRule = "id = @request.auth.id";
  return app.save(users);
}, (app) => {
  const users = app.findCollectionByNameOrId("users");
  for (const name of ["role", "active"]) {
    const field = users.fields.find(item => item.name === name);
    if (field) field.protected = false;
  }
  return app.save(users);
});
