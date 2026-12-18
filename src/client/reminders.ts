/** Spoken reminders. Kept in localStorage so they survive a page reload. */
import { bus } from './bus';

export interface Reminder { id: string; at: number; text: string; personId: string }
const KEY = 'ginny.reminders';
const MAX_DELAY = 2 ** 31 - 1;

export class Reminders {
  private items: Reminder[] = [];
  private timers = new Map<string, number>();

  constructor(private onDue: (r: Reminder) => void) {
    try { this.items = JSON.parse(localStorage.getItem(KEY) ?? '[]'); } catch { this.items = []; }
    for (const r of this.items) this.arm(r);
  }

  get pending() { return [...this.items].sort((a, b) => a.at - b.at); }

  add(seconds: number, text: string, personId: string) {
    const r: Reminder = { id: crypto.randomUUID(), at: Date.now() + seconds * 1000, text, personId };
    this.items.push(r);
    this.save();
    this.arm(r);
    bus.emit('log', { level: 'info', msg: `reminder set for ${new Date(r.at).toLocaleTimeString()}: ${text}` });
  }

  private save() { localStorage.setItem(KEY, JSON.stringify(this.items)); }

  private arm(r: Reminder) {
    const wait = Math.max(0, r.at - Date.now());
    this.timers.set(r.id, window.setTimeout(() => {
      if (r.at > Date.now()) { this.arm(r); return; } // longer than setTimeout can hold
      this.items = this.items.filter((x) => x.id !== r.id);
      this.timers.delete(r.id);
      this.save();
      this.onDue(r);
    }, Math.min(wait, MAX_DELAY)));
  }
}
