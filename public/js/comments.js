document.addEventListener("DOMContentLoaded", () => {
  document.addEventListener("fantomixx:comic-ready", event => {
    const comic = event.detail.comic;
    const main = document.querySelector("main.page-wrapper");
    if (!comic?.id || !main) return;

    const section = document.createElement("section");
    section.className = "commentary-section";
    section.id = "commentary";
    section.setAttribute("aria-labelledby", "commentary-title");
    main.append(section);
    const replyRevealCounts = new Map();
    const iconPaths = {
      like: "M7 10v12H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h3Zm0 0 4-7a3 3 0 0 1 2 3v4h5.8a2 2 0 0 1 1.9 2.6l-2.3 8a2 2 0 0 1-1.9 1.4H7",
      reply: "m10 8-4 4 4 4M6 12h8a4 4 0 0 1 4 4v2",
      edit: "m12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4Z",
      delete: "M3 6h18M8 6V4h8v2m3 0-1 14H6L5 6m5 4v6m4-6v6"
    };

    const makeIcon = name => {
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("viewBox", "0 0 24 24");
      svg.setAttribute("aria-hidden", "true");
      svg.setAttribute("focusable", "false");
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", iconPaths[name]);
      svg.append(path);
      return svg;
    };

    const makeIconButton = (name, label) => {
      const button = document.createElement("button");
      button.className = "comment-item__icon-button";
      button.type = "button";
      button.setAttribute("aria-label", label);
      button.title = label;
      button.append(makeIcon(name));
      return button;
    };

    const request = async (url, options = {}) => {
      const response = await fetch(url, {
        credentials: "same-origin",
        cache: "no-store",
        ...options,
        headers: {
          ...(options.headers || {}),
          ...(options.body ? { "Content-Type": "application/json" } : {})
        }
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const error = new Error(data.error || "The request could not be completed.");
        error.status = response.status;
        throw error;
      }
      return data;
    };

    const makeLoginLink = (path, label) => {
      const link = document.createElement("a");
      link.href = `${path}?next=${encodeURIComponent(`${location.pathname}${location.search}#commentary`)}`;
      link.textContent = label;
      return link;
    };

    const loadComments = async (announce = "") => {
      section.replaceChildren();
      const heading = document.createElement("div");
      heading.className = "commentary-heading";
      const title = document.createElement("h2");
      title.id = "commentary-title";
      title.textContent = "Discussion";
      const count = document.createElement("p");
      count.textContent = "Loading comments…";
      count.setAttribute("role", "status");
      heading.append(title, count);
      section.append(heading);

      try {
        const data = await request(`/api/comics/${encodeURIComponent(comic.id)}/comments`);
        const comments = Array.isArray(data.comments) ? data.comments : [];
        count.textContent = `${comments.length} ${comments.length === 1 ? "comment" : "comments"}`;

        if (data.authenticated) {
          const form = document.createElement("form");
          form.className = "commentary-composer";
          const label = document.createElement("label");
          label.htmlFor = "new-comment";
          label.textContent = "Add to the discussion";
          const textarea = document.createElement("textarea");
          textarea.id = "new-comment";
          textarea.name = "content";
          textarea.maxLength = 2000;
          textarea.required = true;
          textarea.placeholder = "Share your thoughts about this comic…";
          const footer = document.createElement("div");
          footer.className = "commentary-composer__footer";
          const hint = document.createElement("span");
          hint.className = "commentary-composer__hint";
          hint.textContent = "Up to 2,000 characters.";
          const submit = document.createElement("button");
          submit.className = "button";
          submit.type = "submit";
          submit.textContent = "Post comment";
          const message = document.createElement("p");
          message.className = "form-message";
          message.setAttribute("role", "status");
          message.setAttribute("aria-live", "polite");
          footer.append(hint, submit);
          form.append(label, textarea, footer, message);
          section.append(form);

          form.addEventListener("submit", async submitEvent => {
            submitEvent.preventDefault();
            if (!form.reportValidity()) return;
            submit.disabled = true;
            submit.textContent = "Posting…";
            message.textContent = "";
            try {
              await request(`/api/comics/${encodeURIComponent(comic.id)}/comments`, {
                method: "POST",
                body: JSON.stringify({ content: textarea.value })
              });
              await loadComments("Your comment was posted.");
            } catch (error) {
              message.textContent = error.message;
              if (error.status === 401) {
                message.append(" ", makeLoginLink("/login", "Log in again"));
              }
            } finally {
              submit.disabled = false;
              submit.textContent = "Post comment";
            }
          });
        } else {
          const prompt = document.createElement("div");
          prompt.className = "commentary-composer";
          const text = document.createElement("p");
          text.textContent = "Log in to join the discussion.";
          const links = document.createElement("div");
          links.className = "commentary-composer__footer";
          links.append(makeLoginLink("/login", "Log in"), makeLoginLink("/signup", "Create an account"));
          prompt.append(text, links);
          section.append(prompt);
        }

        if (announce) {
          const confirmation = document.createElement("p");
          confirmation.className = "commentary-composer__hint";
          confirmation.setAttribute("role", "status");
          confirmation.textContent = announce;
          section.append(confirmation);
        }

        const list = document.createElement("ol");
        list.className = "comment-list";
        list.setAttribute("aria-label", "Comic comments");
        if (!comments.length) {
          const empty = document.createElement("li");
          empty.className = "status-message";
          empty.textContent = "No comments yet. Start the conversation.";
          list.append(empty);
        }

        const commentsById = new Map(comments.map(comment => [comment.id, { ...comment, replies: [] }]));
        const roots = [];
        comments.forEach(comment => {
          const item = commentsById.get(comment.id);
          const parent = comment.parentComment && commentsById.get(comment.parentComment);
          if (parent && parent.id !== item.id) {
            item.parent = parent;
            parent.replies.push(item);
          } else {
            roots.push(item);
          }
        });
        roots.forEach(comment => list.append(renderComment(comment, data.authenticated)));
        section.append(list);
      } catch (error) {
        console.error("Could not load comic discussion:", error);
        const status = document.createElement("p");
        status.className = "status-message status-message--error";
        status.setAttribute("role", "alert");
        status.textContent = "Comments could not be loaded. Please try again later.";
        section.append(status);
      }
    };

    function renderComment(comment, authenticated) {
      const item = document.createElement("li");
      item.className = "comment-item";

      const header = document.createElement("div");
      header.className = "comment-item__header";
      const author = document.createElement("span");
      author.className = "comment-item__author";
      author.textContent = comment.author?.name || "Reader";
      const date = document.createElement("time");
      date.className = "comment-item__date";
      date.dateTime = comment.created || "";
      date.textContent = comment.created
        ? new Date(comment.created).toLocaleString()
        : "Date unavailable";
      header.append(author, date);

      let replyContext = null;
      if (comment.parent) {
        replyContext = document.createElement("p");
        replyContext.className = "comment-item__reply-context";
        const label = document.createElement("span");
        label.textContent = "Replying to ";
        const parentAuthor = document.createElement("span");
        parentAuthor.className = "comment-item__reply-author";
        parentAuthor.textContent = comment.parent.author?.name || "Reader";
        replyContext.append(label, parentAuthor);
      }

      const content = document.createElement("p");
      content.className = "comment-item__content";
      content.textContent = comment.content;
      const actions = document.createElement("div");
      actions.className = "comment-item__actions";
      const reply = makeIconButton("reply", `Reply to ${comment.author?.name || "Reader"}`);
      reply.setAttribute("aria-expanded", "false");
      const replyArea = document.createElement("div");
      replyArea.className = "comment-item__reply-area";
      replyArea.id = `reply-area-${comment.id}`;
      replyArea.hidden = true;
      reply.setAttribute("aria-controls", replyArea.id);
      const like = makeIconButton("like", "");
      const likeCount = document.createElement("span");
      likeCount.className = "comment-item__like-count";
      like.setAttribute("aria-pressed", String(Boolean(comment.liked)));
      const updateLikeButton = () => {
        const total = Number(comment.likeCount) || 0;
        like.setAttribute("aria-pressed", String(Boolean(comment.liked)));
        like.setAttribute("aria-label", `${comment.liked ? "Unlike" : "Like"} comment · ${total} ${total === 1 ? "like" : "likes"}`);
        like.title = `${comment.liked ? "Unlike" : "Like"} comment`;
        likeCount.textContent = String(total);
      };
      like.append(likeCount);
      updateLikeButton();
      actions.append(like, reply);

      const error = document.createElement("p");
      error.className = "comment-item__error";
      error.setAttribute("role", "status");
      error.setAttribute("aria-live", "polite");

      like.addEventListener("click", async () => {
        const oldLiked = like.getAttribute("aria-pressed") === "true";
        const oldCount = Number(comment.likeCount) || 0;
        const desired = !oldLiked;
        like.disabled = true;
        like.setAttribute("aria-pressed", String(desired));
        comment.liked = desired;
        comment.likeCount = Math.max(0, oldCount + (desired ? 1 : -1));
        updateLikeButton();
        error.textContent = "";
        try {
          const result = await request(`/api/comments/${encodeURIComponent(comment.id)}/like`, {
            method: "PUT",
            body: JSON.stringify({ liked: desired })
          });
          comment.liked = result.liked;
          comment.likeCount = result.likeCount;
          like.setAttribute("aria-pressed", String(result.liked));
          updateLikeButton();
        } catch (requestError) {
          comment.liked = oldLiked;
          comment.likeCount = oldCount;
          like.setAttribute("aria-pressed", String(oldLiked));
          updateLikeButton();
          error.textContent = requestError.message;
        } finally {
          like.disabled = false;
        }
      });

      reply.addEventListener("click", () => {
        const opening = replyArea.hidden;
        replyArea.hidden = !opening;
        reply.setAttribute("aria-expanded", String(opening));
        if (!opening) return;

        replyArea.replaceChildren();
        if (!authenticated) {
          const prompt = document.createElement("p");
          prompt.className = "comment-reply-prompt";
          prompt.append("Log in to reply. ");
          prompt.append(makeLoginLink("/login", "Log in"), " or ", makeLoginLink("/signup", "create an account"));
          replyArea.append(prompt);
          return;
        }

        const form = document.createElement("form");
        form.className = "comment-reply-form";
        const label = document.createElement("label");
        label.htmlFor = `reply-comment-${comment.id}`;
        label.textContent = `Reply to ${comment.author?.name || "Reader"}`;
        const textarea = document.createElement("textarea");
        textarea.id = label.htmlFor;
        textarea.name = "content";
        textarea.maxLength = 2000;
        textarea.required = true;
        textarea.placeholder = "Write a reply…";
        const footer = document.createElement("div");
        footer.className = "comment-edit-form__actions";
        const send = document.createElement("button");
        send.className = "comment-item__button";
        send.type = "submit";
        send.textContent = "Send reply";
        const cancel = document.createElement("button");
        cancel.className = "comment-item__button";
        cancel.type = "button";
        cancel.textContent = "Cancel";
        const replyError = document.createElement("p");
        replyError.className = "comment-item__error";
        replyError.setAttribute("role", "status");
        replyError.setAttribute("aria-live", "polite");
        footer.append(send, cancel);
        form.append(label, textarea, footer, replyError);
        replyArea.append(form);
        textarea.focus();

        cancel.addEventListener("click", () => {
          replyArea.hidden = true;
          reply.setAttribute("aria-expanded", "false");
          reply.focus();
        });
        form.addEventListener("submit", async submitEvent => {
          submitEvent.preventDefault();
          if (!form.reportValidity()) return;
          send.disabled = true;
          send.textContent = "Sending…";
          replyError.textContent = "";
          try {
            await request(`/api/comics/${encodeURIComponent(comic.id)}/comments`, {
              method: "POST",
              body: JSON.stringify({ content: textarea.value, parentComment: comment.id })
            });
            await loadComments("Your reply was posted.");
          } catch (requestError) {
            replyError.textContent = requestError.message;
            if (requestError.status === 401) {
              replyError.append(" ", makeLoginLink("/login", "Log in again"));
            }
          } finally {
            send.disabled = false;
            send.textContent = "Send reply";
          }
        });
      });

      if (comment.isOwner) {
        const edit = document.createElement("button");
        edit.className = "comment-item__icon-button";
        edit.type = "button";
        edit.setAttribute("aria-label", "Edit comment");
        edit.title = "Edit comment";
        edit.append(makeIcon("edit"));
        const remove = makeIconButton("delete", "Delete comment");
        actions.append(edit, remove);

        const editForm = document.createElement("form");
        editForm.className = "comment-edit-form";
        editForm.hidden = true;
        const editLabel = document.createElement("label");
        editLabel.htmlFor = `edit-comment-${comment.id}`;
        editLabel.textContent = "Edit your comment";
        const editArea = document.createElement("textarea");
        editArea.id = editLabel.htmlFor;
        editArea.name = "content";
        editArea.maxLength = 2000;
        editArea.required = true;
        editArea.value = comment.content;
        const editActions = document.createElement("div");
        editActions.className = "comment-edit-form__actions";
        const save = document.createElement("button");
        save.className = "comment-item__button";
        save.type = "submit";
        save.textContent = "Save changes";
        const cancel = document.createElement("button");
        cancel.className = "comment-item__button";
        cancel.type = "button";
        cancel.textContent = "Cancel";
        editActions.append(save, cancel);
        editForm.append(editLabel, editArea, editActions);

        edit.addEventListener("click", () => {
          editForm.hidden = !editForm.hidden;
          if (!editForm.hidden) editArea.focus();
        });
        cancel.addEventListener("click", () => {
          editArea.value = comment.content;
          editForm.hidden = true;
          edit.focus();
        });
        editForm.addEventListener("submit", async submitEvent => {
          submitEvent.preventDefault();
          if (!editForm.reportValidity()) return;
          save.disabled = true;
          try {
            await request(`/api/comments/${encodeURIComponent(comment.id)}`, {
              method: "PATCH",
              body: JSON.stringify({ content: editArea.value })
            });
            await loadComments("Your comment was updated.");
          } catch (requestError) {
            error.textContent = requestError.message;
          } finally {
            save.disabled = false;
          }
        });
        remove.addEventListener("click", async () => {
          if (!window.confirm("Delete your comment? Its replies will remain in the discussion, and its likes will be removed.")) return;
          remove.disabled = true;
          try {
            await request(`/api/comments/${encodeURIComponent(comment.id)}`, { method: "DELETE" });
            await loadComments("Your comment was deleted.");
          } catch (requestError) {
            error.textContent = requestError.message;
          } finally {
            remove.disabled = false;
          }
        });
        item.append(header, ...(replyContext ? [replyContext] : []), content, actions, replyArea, editForm, error);
      } else {
        item.append(header, ...(replyContext ? [replyContext] : []), content, actions, replyArea, error);
      }

      if (comment.replies.length) {
        const replies = document.createElement("ol");
        replies.className = "comment-list comment-list--replies";
        replies.setAttribute("aria-label", `Replies to ${comment.author?.name || "Reader"}`);
        comment.replies.sort((a, b) => new Date(a.created || 0) - new Date(b.created || 0));
        const controls = document.createElement("div");
        controls.className = "comment-item__thread-controls";
        const more = document.createElement("button");
        more.className = "comment-item__thread-toggle";
        more.type = "button";
        more.setAttribute("aria-controls", `replies-${comment.id}`);
        replies.id = `replies-${comment.id}`;
        const less = document.createElement("button");
        less.className = "comment-item__thread-toggle";
        less.type = "button";
        less.textContent = "Less";
        less.hidden = true;

        const renderReplies = () => {
          const visibleCount = Math.min(
            comment.replies.length,
            Math.max(1, replyRevealCounts.get(comment.id) || 1)
          );
          replies.replaceChildren(
            ...comment.replies
              .slice(0, visibleCount)
              .map(child => renderComment(child, authenticated))
          );
          more.hidden = visibleCount >= comment.replies.length;
          more.textContent = `More replies (${comment.replies.length - visibleCount})`;
          less.hidden = visibleCount <= 1;
        };

        more.addEventListener("click", () => {
          const current = replyRevealCounts.get(comment.id) || 1;
          replyRevealCounts.set(comment.id, current + 1);
          renderReplies();
          if (more.hidden) less.focus();
        });
        less.addEventListener("click", () => {
          replyRevealCounts.set(comment.id, 1);
          const resetDescendants = parent => {
            parent.replies.forEach(child => {
              replyRevealCounts.delete(child.id);
              resetDescendants(child);
            });
          };
          resetDescendants(comment);
          renderReplies();
          more.focus();
        });
        item.append(replies);
        if (comment.replies.length > 1) {
          controls.append(more, less);
          item.append(controls);
        }
        renderReplies();
      }
      return item;
    }

    loadComments();
  });
});
