/// <reference path="../pb_data/types.d.ts" />

migrate((app) => {
  const collection = new Collection({
    createRule: null,
    deleteRule: null,
    fields: [
      {
        autogeneratePattern: "[a-z0-9]{15}",
        help: "",
        hidden: false,
        id: "text3208210256",
        max: 15,
        min: 15,
        name: "id",
        pattern: "^[a-z0-9]+$",
        presentable: false,
        primaryKey: true,
        required: true,
        system: true,
        type: "text"
      },
      {
        help: "",
        hidden: false,
        id: "autodate2990389176",
        name: "created",
        onCreate: true,
        onUpdate: false,
        presentable: false,
        system: false,
        type: "autodate"
      },
      {
        help: "",
        hidden: false,
        id: "autodate3332085495",
        name: "updated",
        onCreate: true,
        onUpdate: true,
        presentable: false,
        system: false,
        type: "autodate"
      },
      {
        autogeneratePattern: "",
        help: "",
        hidden: true,
        id: "text_reset_token_hash",
        max: 64,
        min: 64,
        name: "token_hash",
        pattern: "^[a-f0-9]{64}$",
        presentable: false,
        primaryKey: false,
        required: true,
        system: false,
        type: "text"
      },
      {
        autogeneratePattern: "",
        help: "",
        hidden: true,
        id: "text_reset_account_collection",
        max: 10,
        min: 5,
        name: "account_collection",
        pattern: "^(users|admins)$",
        presentable: false,
        primaryKey: false,
        required: true,
        system: false,
        type: "text"
      },
      {
        autogeneratePattern: "",
        help: "",
        hidden: true,
        id: "text_reset_account_id",
        max: 15,
        min: 15,
        name: "account_id",
        pattern: "^[a-z0-9]{15}$",
        presentable: false,
        primaryKey: false,
        required: true,
        system: false,
        type: "text"
      },
      {
        autogeneratePattern: "",
        help: "",
        hidden: true,
        id: "text_reset_expires_at",
        max: 30,
        min: 20,
        name: "expires_at",
        pattern: "",
        presentable: false,
        primaryKey: false,
        required: true,
        system: false,
        type: "text"
      }
    ],
    id: "pbc_password_reset_tokens",
    indexes: [
      "CREATE UNIQUE INDEX idx_password_reset_tokens_hash ON password_reset_tokens (token_hash)",
      "CREATE INDEX idx_password_reset_tokens_account ON password_reset_tokens (account_collection, account_id)"
    ],
    listRule: null,
    name: "password_reset_tokens",
    system: false,
    type: "base",
    updateRule: null,
    viewRule: null
  });
  return app.save(collection);
}, (app) => {
  const collection = app.findCollectionByNameOrId("password_reset_tokens");
  if (collection) return app.delete(collection);
});
