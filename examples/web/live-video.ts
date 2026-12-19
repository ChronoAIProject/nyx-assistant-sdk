import type { NyxAssistantElement } from "@chronoai/nyx-assistant-sdk/widget";

/** Invoke from a Share both views click after the visitor has selected both players. */
export async function shareBothViews(widget: NyxAssistantElement, left: HTMLVideoElement, right: HTMLVideoElement) {
  const input = widget.liveVideo;
  if (!input) throw new Error("Start a video-capable Live call first");
  if (left.readyState < 2 || right.readyState < 2) throw new Error("Load both videos first");

  const canvas = document.createElement("canvas");
  canvas.width = 1280;
  canvas.height = 360;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas unavailable");
  const draw = () => {
    context.fillStyle = "black";
    context.fillRect(0, 0, canvas.width, canvas.height);
    for (const [i, player] of [left, right].entries()) {
      if (player.readyState < 2 || !player.videoWidth || !player.videoHeight) continue;
      const scale = Math.min(640 / player.videoWidth, 360 / player.videoHeight);
      const w = player.videoWidth * scale, h = player.videoHeight * scale;
      context.drawImage(player, i * 640 + (640 - w) / 2, (360 - h) / 2, w, h);
    }
  };
  draw();
  const [track] = canvas.captureStream(10).getVideoTracks();
  if (!track) throw new Error("Canvas capture unavailable");
  let timer: ReturnType<typeof setInterval> | undefined;
  const release = () => {
    clearInterval(timer);
    input.signal.removeEventListener("abort", release);
    widget.removeEventListener("nyx-state", changed);
    track.stop();
  };
  const changed = () => {
    if (input.hostTrack !== track) release();
  };
  try {
    await input.setTrack(track);
    if (input.signal.aborted || input.hostTrack !== track) throw new Error("Video sharing ended");
    timer = setInterval(draw, 100);
    input.signal.addEventListener("abort", release, {once: true});
    widget.addEventListener("nyx-state", changed);
    return async () => {
      if (input.hostTrack === track) await input.setTrack(null);
    };
  } catch (error) {
    release();
    throw error;
  }
}
