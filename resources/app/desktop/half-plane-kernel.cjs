'use strict';

// Builds a portable SIMD128 kernel using the WebAssembly binary instruction format.
// Each iteration reads sixteen low bytes and sixteen high bytes and writes sixty-four Float32 bytes.
// The widening rules use the IEEE 754 encoded fields, including subnormals and signed NaN payloads.
function createHalfPlaneKernel() {
  const uleb = value => {
    const out = [];
    do {
      const byte = value & 127;
      value >>>= 7;
      out.push(value ? byte | 128 : byte);
    } while (value);
    return out;
  };
  const section = (id, data) => [id, ...uleb(data.length), ...data];
  const vect = items => [items.length, ...items.flat()];
  const name = value => [value.length, ...Buffer.from(value)];
  const get = index => [0x20, index];         // local.get
  const save = index => [0x21, index];        // local.set
  const imm = value => [0x41, ...(value >= 64 ? [value | 128, 0] : [value])]; // i32.const for small positive comparisons
  const simd = (op, ...args) => [0xfd, ...uleb(op), ...args];
  const v128Load = simd(0x00, 4, 0);
  const v128Store = offset => simd(0x0b, 4, offset);
  const v128Shuffle = lanes => simd(0x0d, ...lanes);
  const v128And = simd(0x4e);
  const v128Or = simd(0x50);
  const v128Bitselect = simd(0x52);
  const i32x4ShiftLeft = simd(0xab);
  const i32x4GreaterEqualUnsigned = simd(0x40);
  const i32x4NotEqual = simd(0x38);
  const f32x4Multiply = simd(0xe6);
  const mask = value => {
    const bits = [value & 255, (value >>> 8) & 255, (value >>> 16) & 255, value >>> 24];
    return simd(0x0c, ...bits, ...bits, ...bits, ...bits);
  };
  const advance = (index, stride) => [...get(index), ...imm(stride), 0x6a, ...save(index)];
  const loop = (locals, inner, outputBytes) => {
    const opcodes = [
      1, locals, 0x7b, // local v128 declarations
      0x02, 0x40,      // block 
      0x03, 0x40,      // loop
      ...get(3), 0x45, 0x0d, 1, // if remaining is zero, exit outer block
      ...get(0), ...v128Load, ...save(4), 
      ...get(1), ...v128Load, ...save(5),
      ...inner,
      ...advance(0,16), ...advance(1,16), ...advance(2,outputBytes),
      ...get(3), ...imm(1), 0x6b, ...save(3),
      0x0c, 0, 0x0b, 0x0b, 0x0b, // go around, close loop/block/function
    ];
    return [...uleb(opcodes.length), ...opcodes];
  };
  const group32 = start => Array.from({length:4},(_,i)=>[start+i,16+start+i,0,0]).flat();
  const widenGroup = start => [
    ...get(4), ...get(5), ...v128Shuffle(group32(start)), ...mask(0x0000ffff), ...v128And, ...save(6),
    ...get(6), ...mask(0x7fff), ...v128And, ...save(7),
    // A float assembled with a reduced exponent is multiplied by 2^112. This handles FP16 subnormals exactly.
    ...get(7), ...imm(13), ...i32x4ShiftLeft, ...mask(0x77800000), ...f32x4Multiply, ...save(8),
    ...get(7), ...mask(0x03ff), ...v128And, ...save(9),
    // Inf/NaN have all-one exponent in Float32. Quiet any NaN while retaining its sign and payload.
    ...get(9), ...imm(13), ...i32x4ShiftLeft, ...mask(0x7f800000), ...v128Or,
    ...get(9), ...mask(0), ...i32x4NotEqual, ...mask(0x00400000), ...v128And, ...v128Or, ...save(9),
    ...get(2),
    ...get(9), ...get(8), ...get(7), ...mask(0x7c00), ...i32x4GreaterEqualUnsigned, ...v128Bitselect,
    ...get(6), ...mask(0x8000), ...v128And, ...imm(16), ...i32x4ShiftLeft, ...v128Or,
    ...v128Store(start*4),
  ];
  const widen = loop(6,[0,4,8,12].flatMap(widenGroup), 64);
  const bytes = Uint8Array.from([
    0x00,0x61,0x73,0x6d,1,0,0,0,
    ...section(1,vect([[0x60,4,0x7f,0x7f,0x7f,0x7f,0]])),
    ...section(3,vect([[0]])),
    ...section(5,[1,1,...uleb(96),...uleb(96)]),
    ...section(7,vect([[...name('memory'),2,0],[...name('widen'),0,0]])),
    ...section(10,vect([widen])),
  ]);
  return new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports;
}

module.exports = { createHalfPlaneKernel };
