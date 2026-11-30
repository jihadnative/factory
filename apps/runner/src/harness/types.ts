import type { JobResult, JobTicket } from "@factory/kernel";

export interface HarnessContext {
  /** Report what the machine is doing right now. Shown on the floor. */
  progress: (note: string) => void;
  signal: AbortSignal;
  workdir: string;
}

export interface Harness {
  name: JobTicket["machine"]["harness"];
  run(ticket: JobTicket, ctx: HarnessContext): Promise<JobResult>;
}
