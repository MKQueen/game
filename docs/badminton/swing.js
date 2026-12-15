// Hold the screen face up, top edge pointing towards the court.
export class Swing {
  until = 0;
  stroke = null;

  feed(event, now, gain, angle) {
    const r = event.rotationRate;
    const a = event.acceleration;
    const pitch = (r?.beta || 0) * Math.cos(angle) - (r?.gamma || 0) * Math.sin(angle);
    const lift = a?.z || 0;
    const speed = Math.max(Math.abs(pitch) / 600, Math.abs(lift) / 24);
    if (now < this.rearm) {
      if (speed * gain > 0.22) this.rearm = Math.max(this.rearm, now + 110);
      return;
    }
    const direction = Math.abs(pitch) >= 100 ? Math.sign(pitch) : Math.sign(lift);
    if (this.stroke && now - this.stroke.last > 85) this.stroke = null;
    if (speed * gain < 0.28 || !direction) {
      this.stroke = null;
      return;
    }
    this.until = now + 160;
    if (this.stroke?.direction !== direction) {
      this.stroke = { direction, start: now, last: now, peak: speed, samples: 1 };
      return;
    }
    const s = this.stroke;
    s.last = now;
    s.peak = Math.max(s.peak, speed);
    s.samples++;
    // Give a light stroke time to accelerate before committing to a drop.
    if (s.samples < 3 || now - s.start < (s.peak >= 0.65 ? 32 : 60)) return;
    this.stroke = null;
    this.until = now + 300;
    this.rearm = now + 360;
    return {
      kind: s.peak < 0.48 ? 'drop' : direction > 0 ? 'clear' : s.peak >= 0.65 ? 'smash' : 'drop',
      power: Math.min(1, s.peak),
    };
  }
}
