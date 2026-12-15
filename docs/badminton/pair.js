// Static Pages transport. Keep the local game's controller protocol.
class CourtLink {
  readyState = 0;
  constructor(host) {
    this.host = host;
    this.peer = new Peer();
    this.peer.on('open', () => {
      this.readyState = 1;
      this.onopen();
    });
    this.peer.on('connection', c => {
      if (!host || c.metadata?.secret !== this.secret) return c.close();
      this.attach(c);
    });
    this.peer.on('error', () => this.close());
    this.peer.on('disconnected', () => {
      if (!this.peer.destroyed && !this.link?.open) this.close();
    });
  }
  emit(data) { this.onmessage({data: JSON.stringify(data)}); }
  attach(c) {
    const timeout = setTimeout(() => {
      if (!c.open && !this.host) this.close();
    }, 15000);
    c.on('open', () => {
      clearTimeout(timeout);
      this.link?.close();
      this.link = c;
      if (this.host) {
        this.emit({type:'padStatus', connected:true});
        c.send({type:'welcome'});
      }
    });
    c.on('data', m => {
      if (c !== this.link || !m) return;
      if (!this.host || ['padInput','padShot','padPresence'].includes(m.type)) this.emit(m);
    });
    c.on('close', () => {
      if (c !== this.link) return;
      this.link = null;
      if (this.host) this.emit({type:'padStatus', connected:false});
      if (!this.host || this.peer.disconnected) this.close();
    });
  }
  send(raw) {
    const m = JSON.parse(raw);
    if (m.type === 'hostJoin') {
      this.link?.close();
      const hex = crypto.randomUUID().replaceAll('-', '');
      this.secret = hex.slice(0,10);
      const token = this.peer.id.replaceAll('-', '') + this.secret;
      this.emit({type:'pair', code:token.slice(0,6).toUpperCase(), secret:token.slice(6)});
    } else if (m.type === 'padJoin') {
      const token = m.code.toLowerCase() + m.secret;
      const id = token.slice(0,32).replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5');
      this.attach(this.peer.connect(id, {reliable:true, metadata:{secret:token.slice(32)}}));
    } else if (this.link?.open && m.type !== 'ping') this.link.send(m);
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.peer.destroy();
    this.onclose?.();
  }
}
