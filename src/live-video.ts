import { LocalizedError } from "./i18n.ts";

/** Bound to one connected GPT-Live call. Capture and release host tracks in the host. */
export interface LiveVideoInput {
  readonly signal: AbortSignal;
  readonly source: "camera" | "host" | null;
  readonly hostTrack: MediaStreamTrack | null;
  /** Replace the single outgoing video track, or detach with null. Never stops a host track. */
  setTrack(track: MediaStreamTrack | null): Promise<void>;
}

export class LiveVideo implements LiveVideoInput {
  readonly signal: AbortSignal;
  readonly #sender: RTCRtpSender;
  readonly #changed: () => void;
  readonly #fatal: () => void;
  #current: MediaStreamTrack | null = null;
  #camera?: MediaStreamTrack;
  #request?: AbortController;
  #queue = Promise.resolve();

  constructor(sender: RTCRtpSender, signal: AbortSignal, changed: () => void, fatal: () => void) {
    this.signal = signal;
    this.#sender = sender;
    this.#changed = changed;
    this.#fatal = fatal;
    signal.addEventListener("abort", () => {
      this.#request?.abort();
      this.#release();
    }, { once: true });
  }

  get source() { return this.#camera ? "camera" as const : this.#current ? "host" as const : null; }
  get hostTrack() { return this.#camera ? null : this.#current; }
  get requestingCamera() { return !!this.#request; }

  #ended = () => { void this.#replace(null, undefined, this.#current).catch(() => {}); };
  #release() {
    this.#current?.removeEventListener("ended", this.#ended);
    this.#current = null;
    if (this.#camera?.readyState === "live") this.#camera.stop();
    this.#camera = undefined;
  }

  async toggleCamera() {
    this.signal.throwIfAborted();
    if (this.#request || this.#current) return this.setTrack(null);
    const request = this.#request = new AbortController();
    this.#changed();
    let track: MediaStreamTrack | undefined;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: true });
      track = stream.getVideoTracks()[0];
      for (const other of stream.getTracks()) if (other !== track) other.stop();
      if (request.signal.aborted) return;
      if (!track) throw new LocalizedError("videoUnavailable");
      const cancel = () => track!.stop();
      request.signal.addEventListener("abort", cancel, {once: true});
      try { await this.#replace(track, request.signal); }
      finally { request.signal.removeEventListener("abort", cancel); }
    } catch (error) {
      if (!request.signal.aborted) throw error;
    } finally {
      if (track && track !== this.#camera && track.readyState !== "ended") track.stop();
      if (this.#request === request) {
        this.#request = undefined;
        this.#changed();
      }
    }
  }

  async setTrack(track: MediaStreamTrack | null) {
    this.signal.throwIfAborted();
    if (track !== null && (track?.kind !== "video" || track.readyState !== "live"))
      throw new TypeError("Expected a live video track or null");
    const request = this.#request;
    this.#request = undefined;
    request?.abort();
    const replacement = this.#replace(track);
    // Superseding a prompt takes effect even if the queued replacement fails.
    if (request) this.#changed();
    await replacement;
  }

  #replace(track: MediaStreamTrack | null, capture?: AbortSignal, ended?: MediaStreamTrack | null) {
    // Serialize native replacements. A permission prompt must never block a stop request.
    const operation = this.#queue.then(async () => {
      this.signal.throwIfAborted();
      capture?.throwIfAborted();
      if (ended && this.#current !== ended) return;
      if (track?.readyState === "ended") throw new LocalizedError("videoUnavailable");
      if (track !== this.#current) {
        try { await this.#sender.replaceTrack(track); }
        catch (error) {
          if (!track && !this.signal.aborted) this.#fatal();
          throw error;
        }
        // A native swap can settle after hangup already detached the sender.
        if (this.signal.aborted && track && this.#sender.track === track) {
          await this.#sender.replaceTrack(null).catch(() => {});
        }
        this.signal.throwIfAborted();
        this.#release();
        this.#current = track;
        if (capture && track) this.#camera = track;
        track?.addEventListener("ended", this.#ended, {once: true});
        if (track && (track.readyState !== "live" || capture?.aborted)) {
          this.#ended();
          throw new LocalizedError("videoUnavailable");
        }
      }
      this.#changed();
    });
    this.#queue = operation.catch(() => {});
    return operation;
  }
}
