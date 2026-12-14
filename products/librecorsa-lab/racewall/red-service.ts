import type { RedPitServiceRequest } from "./room-protocol";

type ServiceJob = { request: RedPitServiceRequest; remainingS: number };

/** Work only while this car is stopped in its official red-flag queue position. */
export class RedQueueService {
  private episode: string | null = null;
  private job: ServiceJob | null = null;
  private served = false;

  sync(episode: string | null, parked: boolean): RedPitServiceRequest | null {
    if (this.episode !== episode) {
      this.episode = episode;
      this.served = false;
      this.job = null;
      return null;
    }
    if (!parked && this.job) {
      const stopped = this.job.request;
      this.job = null;
      return stopped;
    }
    return null;
  }

  start(request: RedPitServiceRequest, seconds: number) {
    if (!this.episode || this.job || this.served || !Number.isFinite(seconds) || seconds <= 0) return false;
    this.job = { request: { ...request }, remainingS: seconds };
    return true;
  }

  step(seconds: number) {
    const job = this.job;
    if (!job || !Number.isFinite(seconds) || seconds <= 0) return null;
    job.remainingS -= seconds;
    if (job.remainingS > 0) return null;
    this.served = true;
    this.job = null;
    return job.request;
  }

  get busy() { return this.job !== null; }
  get remainingS() { return Math.max(0, this.job?.remainingS ?? 0); }
  get done() { return this.served; }
}
