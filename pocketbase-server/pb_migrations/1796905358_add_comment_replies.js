/// <reference path="../pb_data/types.d.ts" />

migrate((app) => {
  const comments = app.findCollectionByNameOrId("comic_comments");
  comments.fields.add(new Field({
    cascadeDelete: false,
    collectionId: comments.id,
    help: "",
    hidden: false,
    id: "rel_comic_comments_parent",
    maxSelect: 1,
    minSelect: 0,
    name: "parent_comment",
    presentable: false,
    required: false,
    system: false,
    type: "relation"
  }));
  return app.save(comments);
}, (app) => {
  const comments = app.findCollectionByNameOrId("comic_comments");
  comments.fields.removeByName("parent_comment");
  return app.save(comments);
});
