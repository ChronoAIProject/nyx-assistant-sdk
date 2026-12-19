export type TourBriefing = string | {summary: string; lookupTool: string};

/** Start collecting optional host updates for one uninterrupted stretch of narration. */
export type TourBriefings = (signal: AbortSignal) => () => TourBriefing | undefined;

// Realtime can finish generating a response well before its audio finishes playing.
export class RealtimeTour {
  #active = false;
  #responding = false;
  #playing = false;
  #visitorSpeaking = false;
  #waitingForTools = false;
  #timer?: ReturnType<typeof setTimeout>;
  #period?: AbortController;
  #readBriefing?: () => TourBriefing | undefined;
  readonly #next: (briefing?: TourBriefing) => void;
  readonly #briefings?: TourBriefings;
  constructor(next: (briefing?: TourBriefing) => void, briefings?: TourBriefings) {
    this.#next = next;
    this.#briefings = briefings;
  }

  setActive(active: boolean) {
    if (active === this.#active) return;
    this.#active = active;
    if (active && this.#briefings) {
      this.#period = new AbortController();
      try { this.#readBriefing = this.#briefings(this.#period.signal); }
      catch { /* The tour can proceed without host updates. */ }
    } else if (!active) {
      clearTimeout(this.#timer);
      this.#period?.abort();
      this.#period = undefined;
      this.#readBriefing = undefined;
    }
  }

  observe(event: {type: string; response?: {output?: {type: string}[]}}) {
    switch (event.type) {
      case "response.created":
        this.#responding = true;
        this.#waitingForTools = false;
        break;
      case "response.done":
        this.#responding = false;
        this.#waitingForTools = !!event.response?.output?.some(item => item.type === "function_call");
        break;
      case "output_audio_buffer.started": this.#playing = true; break;
      case "output_audio_buffer.stopped":
      case "output_audio_buffer.cleared": this.#playing = false; break;
      case "input_audio_buffer.speech_started": this.#visitorSpeaking = true; break;
      case "input_audio_buffer.speech_stopped":
        this.#visitorSpeaking = false;
        // The provider's VAD creates the visitor's response.
        this.#responding = true;
        break;
      default: return;
    }
    this.#schedule(this.#responding || this.#playing || this.#visitorSpeaking || this.#waitingForTools);
  }

  // Live has no end-of-speech event. Reset the quiet interval on each speaker's
  // transcript, defer for delegated work and check playout before continuing.
  observeLive(busy: boolean, playing: () => boolean) {
    this.#schedule(busy, playing);
  }

  #schedule(busy: boolean, playing?: () => boolean) {
    clearTimeout(this.#timer);
    if (this.#active && !busy) {
      this.#timer = setTimeout(() => {
        if (playing?.()) { this.#schedule(false, playing); return; }
        let briefing: TourBriefing | undefined;
        try {
          const update = this.#readBriefing?.();
          const summary = (typeof update === "string" ? update : update?.summary)?.trim().slice(0, 384);
          if (summary) briefing = typeof update === "object" ? {summary, lookupTool: update.lookupTool} : summary;
        }
        catch { /* A failed update must not interrupt narration. */ }
        this.#next(briefing || undefined);
      }, 4200);
    }
  }
}
