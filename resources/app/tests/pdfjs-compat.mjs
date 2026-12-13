if (typeof Uint8Array.prototype.toHex !== 'function') {
  Object.defineProperty(Uint8Array.prototype, 'toHex', {
    value() { return Array.from(this, byte => byte.toString(16).padStart(2, '0')).join(''); },
  });
}
if (typeof Map.prototype.getOrInsertComputed !== 'function') {
  Object.defineProperty(Map.prototype, 'getOrInsertComputed', {
    value(key, compute) {
      if (!this.has(key)) this.set(key, compute(key));
      return this.get(key);
    },
  });
}
