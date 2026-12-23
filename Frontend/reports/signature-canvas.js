export function bindSignatureCanvas({ canvas, clearButton, saveButton, onSave, onEmpty }) {
    if (!canvas || canvas.dataset.ready === "true") return null;
    canvas.dataset.ready = "true";

    const context = canvas.getContext("2d");
    if (!context) return null;

    let drawing = false;
    let hasInk = false;
    let pixelRatio = 1;
    let logicalWidth = 0;
    let logicalHeight = 0;

    const configureContext = () => {
        context.lineWidth = 2;
        context.lineCap = "round";
        context.lineJoin = "round";
        context.strokeStyle = "#172554";
    };

    // The settings' account section can be hidden when the modal first opens.
    // In that case clientWidth is zero, so size the backing canvas again when
    // the user actually starts drawing.
    const syncCanvasSize = () => {
        const bounds = canvas.getBoundingClientRect();
        if (!bounds.width || !bounds.height) return false;

        pixelRatio = window.devicePixelRatio || 1;
        logicalWidth = bounds.width;
        logicalHeight = bounds.height;
        const width = Math.max(1, Math.round(logicalWidth * pixelRatio));
        const height = Math.max(1, Math.round(logicalHeight * pixelRatio));

        if (canvas.width !== width || canvas.height !== height) {
            canvas.width = width;
            canvas.height = height;
        }
        context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
        configureContext();
        return true;
    };

    syncCanvasSize();

    const point = (event) => {
        const bounds = canvas.getBoundingClientRect();
        return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
    };

    canvas.addEventListener("pointerdown", (event) => {
        if (event.pointerType === "mouse" && event.button !== 0) return;
        event.preventDefault();
        if (!syncCanvasSize()) return;

        drawing = true;
        canvas.setPointerCapture?.(event.pointerId);
        const position = point(event);
        context.beginPath();
        context.moveTo(position.x, position.y);
        context.lineTo(position.x + 0.01, position.y + 0.01);
        context.stroke();
        hasInk = true;
    });

    canvas.addEventListener("pointermove", (event) => {
        if (!drawing) return;
        event.preventDefault();
        const position = point(event);
        context.lineTo(position.x, position.y);
        context.stroke();
        hasInk = true;
    });

    const stopDrawing = () => { drawing = false; };
    canvas.addEventListener("pointerup", stopDrawing);
    canvas.addEventListener("pointercancel", stopDrawing);
    canvas.addEventListener("lostpointercapture", stopDrawing);

    clearButton?.addEventListener("click", (event) => {
        event.preventDefault();
        if (!syncCanvasSize()) return;
        context.clearRect(0, 0, logicalWidth, logicalHeight);
        hasInk = false;
    });

    saveButton?.addEventListener("click", async (event) => {
        event.preventDefault();
        if (!hasInk) return onEmpty?.();
        await onSave?.({ event, signatureData: canvas.toDataURL("image/png") });
    });

    return {
        clear: () => {
            if (!syncCanvasSize()) return;
            context.clearRect(0, 0, logicalWidth, logicalHeight);
            hasInk = false;
        },
    };
}
