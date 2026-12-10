/// <reference path="../pb_data/types.d.ts" />

const recordFields = () => [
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
    hidden: false,
    id: "autodate3332085495",
    name: "updated",
    onCreate: true,
    onUpdate: true,
    presentable: false,
    system: false,
    type: "autodate"
  }
];

const relationField = (id, name, collectionId, required, cascadeDelete = true) => ({
  cascadeDelete,
  collectionId,
  help: "",
  hidden: false,
  id,
  maxSelect: 1,
  minSelect: required ? 1 : 0,
  name,
  presentable: false,
  required,
  system: false,
  type: "relation"
});

const textField = (id, name, { max = 0, min = 0, hidden = false, required = false } = {}) => ({
  autogeneratePattern: "",
  help: "",
  hidden,
  id,
  max,
  min,
  name,
  pattern: "",
  presentable: false,
  primaryKey: false,
  required,
  system: false,
  type: "text"
});

const addPrivateCollection = (app, { id, name, fields, indexes }) => app.save(new Collection({
  createRule: null,
  deleteRule: null,
  fields: [...recordFields(), ...fields],
  id,
  indexes,
  listRule: null,
  name,
  system: false,
  type: "base",
  updateRule: null,
  viewRule: null
}));

migrate((app) => {
  const usersId = app.findCollectionByNameOrId("users").id;
  const adminsId = app.findCollectionByNameOrId("admins").id;
  const comicsId = app.findCollectionByNameOrId("comics").id;

  addPrivateCollection(app, {
    id: "pbc_reading_list",
    name: "reading_list",
    fields: [
      relationField("rel_reading_user", "user", usersId, false),
      relationField("rel_reading_admin", "admin", adminsId, false),
      relationField("rel_reading_comic", "comic", comicsId, true)
    ],
    indexes: [
      "CREATE UNIQUE INDEX idx_reading_list_user_comic ON reading_list (user, comic)",
      "CREATE UNIQUE INDEX idx_reading_list_admin_comic ON reading_list (admin, comic)"
    ]
  });

  addPrivateCollection(app, {
    id: "pbc_favorites",
    name: "favorites",
    fields: [
      relationField("rel_favorites_user", "user", usersId, false),
      relationField("rel_favorites_admin", "admin", adminsId, false),
      relationField("rel_favorites_comic", "comic", comicsId, true)
    ],
    indexes: [
      "CREATE UNIQUE INDEX idx_favorites_user_comic ON favorites (user, comic)",
      "CREATE UNIQUE INDEX idx_favorites_admin_comic ON favorites (admin, comic)"
    ]
  });

  addPrivateCollection(app, {
    id: "pbc_comic_likes",
    name: "comic_likes",
    fields: [
      relationField("rel_comic_likes_comic", "comic", comicsId, true),
      relationField("rel_comic_likes_user", "user", usersId, false),
      relationField("rel_comic_likes_admin", "admin", adminsId, false),
      textField("text_comic_likes_identity", "identity", { max: 100, min: 1, hidden: true, required: true })
    ],
    indexes: [
      "CREATE UNIQUE INDEX idx_comic_likes_comic_identity ON comic_likes (comic, identity)"
    ]
  });

  addPrivateCollection(app, {
    id: "pbc_comic_comments",
    name: "comic_comments",
    fields: [
      relationField("rel_comic_comments_comic", "comic", comicsId, true),
      relationField("rel_comic_comments_author_user", "author_user", usersId, false),
      relationField("rel_comic_comments_author_admin", "author_admin", adminsId, false),
      textField("text_comic_comments_content", "content", { max: 2000, min: 1, required: true })
    ],
    indexes: [
      "CREATE INDEX idx_comic_comments_comic_created ON comic_comments (comic, created)"
    ]
  });

  addPrivateCollection(app, {
    id: "pbc_comment_likes",
    name: "comment_likes",
    fields: [
      relationField("rel_comment_likes_comment", "comment", "pbc_comic_comments", true),
      relationField("rel_comment_likes_user", "user", usersId, false),
      relationField("rel_comment_likes_admin", "admin", adminsId, false),
      textField("text_comment_likes_identity", "identity", { max: 100, min: 1, hidden: true, required: true })
    ],
    indexes: [
      "CREATE UNIQUE INDEX idx_comment_likes_comment_identity ON comment_likes (comment, identity)"
    ]
  });
}, (app) => {
  for (const name of ["comment_likes", "comic_comments", "comic_likes", "favorites", "reading_list"]) {
    const collection = app.findCollectionByNameOrId(name);
    if (collection) app.delete(collection);
  }
});
