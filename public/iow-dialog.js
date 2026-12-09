(() => {
  let pending = Promise.resolve();

  function openDialog(type, title, message, confirmation, buttonText) {
    let dialog = document.getElementById("iowDialog");

    if (!dialog) {
      document.body.insertAdjacentHTML("beforeend", `
        <dialog id="iowDialog" class="iow-dialog"
          aria-labelledby="iowDialogTitle"
          aria-describedby="iowDialogText">
          <div id="iowDialogIcon" class="iow-dialog-icon" aria-hidden="true"></div>
          <h2 id="iowDialogTitle"></h2>
          <p id="iowDialogText"></p>
          <form method="dialog">
            <button type="submit" id="iowDialogCancel"
              class="iow-dialog-cancel" value="cancel" hidden>Cancel</button>
            <button type="submit" id="iowDialogConfirm"
              class="iow-dialog-button" value="ok">OK</button>
          </form>
        </dialog>
      `);

      dialog = document.getElementById("iowDialog");
    }

    const cancel = document.getElementById("iowDialogCancel");
    const button = document.getElementById("iowDialogConfirm");

    dialog.dataset.type = type;
    dialog.dataset.confirmation = String(confirmation);
    dialog.returnValue = "";

    document.getElementById("iowDialogTitle").textContent = title;
    document.getElementById("iowDialogText").textContent = message;
    document.getElementById("iowDialogIcon").textContent =
      type === "success" ? "\u2713" : "!";

    cancel.hidden = !confirmation;
    cancel.autofocus = confirmation;
    button.autofocus = !confirmation;
    button.textContent = buttonText;
    button.value = confirmation ? "confirm" : "ok";

    return new Promise((resolve, reject) => {
      const onClose = () => {
        resolve(dialog.returnValue === "confirm");
      };

      dialog.addEventListener("close", onClose, { once: true });

      try {
        dialog.showModal();
      } catch (error) {
        dialog.removeEventListener("close", onClose);
        reject(error);
      }
    });
  }

  function enqueue(type, title, message, confirmation, buttonText) {
    const result = pending.then(async () => {
      try {
        return await openDialog(
          type, title, message, confirmation, buttonText
        );
      } catch {
        if (confirmation) return window.confirm(message);
        window.alert(message);
        return false;
      }
    });

    pending = result.then(() => undefined, () => undefined);
    return result;
  }

  window.showIowAlert = function(type, title, message) {
    return enqueue(type, title, message, false, "OK");
  };

  window.showIowConfirm = function(type, title, message, buttonText = "Confirm") {
    return enqueue(type, title, message, true, buttonText);
  };
})();