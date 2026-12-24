/*
 * The few helpers ui/assets/vr_lens.js takes from three.js, so the look-around page can use that file
 * unchanged without loading three.js. Vertices, triangles and names are three.js's own:
 * geometry.test.ts compares them with ui/assets/three.min.js.
 */
const LookGeometry = (() => {
  class BufferAttribute {
    constructor(array, itemSize) {
      this.array = array;
      this.itemSize = itemSize;
      this.count = array.length / itemSize;
    }
    getX(i) { return this.array[i * this.itemSize]; }
    getY(i) { return this.array[i * this.itemSize + 1]; }
    getZ(i) { return this.array[i * this.itemSize + 2]; }
    setXY(i, x, y) { this.array.set([x, y], i * this.itemSize); }
    setXYZ(i, x, y, z) { this.array.set([x, y, z], i * this.itemSize); }
  }

  class Geometry {
    constructor({ position, normal, uv, index }) {
      this.attributes = {
        position: new BufferAttribute(new Float32Array(position), 3),
        normal: new BufferAttribute(new Float32Array(normal), 3),
        uv: new BufferAttribute(new Float32Array(uv), 2),
      };
      this.index = new Uint16Array(index);
    }
    setAttribute(name, attribute) { this.attributes[name] = attribute; }
    // Only mirrors (factors of 1 and -1), which turn a normal the way they turn a position.
    scale(x, y, z) {
      for (const { array } of [this.attributes.position, this.attributes.normal]) {
        for (let i = 0; i < array.length; i += 3) array.set([array[i] * x, array[i + 1] * y, array[i + 2] * z], i);
      }
    }
  }

  class SphereGeometry extends Geometry {
    constructor(radius, across, down, start, length) {
      const parts = { position: [], normal: [], uv: [], index: [] };
      for (let iy = 0; iy <= down; iy += 1) {
        const v = iy / down;
        const nudge = iy === 0 ? 0.5 / across : iy === down ? -0.5 / across : 0;
        for (let ix = 0; ix <= across; ix += 1) {
          const u = ix / across;
          const point = [
            -Math.cos(start + u * length) * Math.sin(v * Math.PI),
            Math.cos(v * Math.PI),
            Math.sin(start + u * length) * Math.sin(v * Math.PI),
          ];
          parts.position.push(...point.map((value) => value * radius));
          parts.normal.push(...point);
          parts.uv.push(u + nudge, 1 - v);
          if (iy === down || ix === across) continue;
          const b = iy * (across + 1) + ix;
          const c = b + across + 1;
          if (iy !== 0) parts.index.push(b + 1, b, c + 1);
          if (iy !== down - 1) parts.index.push(b, c, c + 1);
        }
      }
      super(parts);
    }
  }

  // Each face: the axes its columns and rows run along, the axis it faces, and their signs.
  const BOX_FACES = [
    [2, 1, 0, -1, -1, 1],
    [2, 1, 0, 1, -1, -1],
    [0, 2, 1, 1, 1, 1],
    [0, 2, 1, 1, -1, -1],
    [0, 1, 2, 1, -1, 1],
    [0, 1, 2, -1, -1, -1],
  ];

  class BoxGeometry extends Geometry {
    // A cube: vr_lens.js asks for equal sides and equal segments.
    constructor(size, _height, _depth, cells) {
      const parts = { position: [], normal: [], uv: [], index: [] };
      BOX_FACES.forEach(([column, row, face, columnSign, rowSign, faceSign], side) => {
        const first = side * (cells + 1) ** 2;
        for (let iy = 0; iy <= cells; iy += 1) {
          for (let ix = 0; ix <= cells; ix += 1) {
            const point = [0, 0, 0];
            point[column] = (ix / cells - 0.5) * size * columnSign;
            point[row] = (iy / cells - 0.5) * size * rowSign;
            point[face] = (size / 2) * faceSign;
            const normal = [0, 0, 0];
            normal[face] = faceSign;
            parts.position.push(...point);
            parts.normal.push(...normal);
            parts.uv.push(ix / cells, 1 - iy / cells);
            if (iy === cells || ix === cells) continue;
            const a = first + iy * (cells + 1) + ix;
            const b = a + cells + 1;
            parts.index.push(a, b, a + 1, b, b + 1, a + 1);
          }
        }
      });
      super(parts);
    }
  }

  class Vector3 {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
    fromBufferAttribute(attribute, i) {
      return Object.assign(this, { x: attribute.getX(i), y: attribute.getY(i), z: attribute.getZ(i) });
    }
    setLength(length) {
      const k = length / Math.hypot(this.x, this.y, this.z);
      return Object.assign(this, { x: this.x * k, y: this.y * k, z: this.z * k });
    }
  }

  class Quaternion {
    constructor(x = 0, y = 0, z = 0, w = 1) { Object.assign(this, { x, y, z, w }); }
    setFromAxisAngle(axis, angle) {
      const s = Math.sin(angle / 2);
      return Object.assign(this, { x: axis.x * s, y: axis.y * s, z: axis.z * s, w: Math.cos(angle / 2) });
    }
    multiply(b) {
      const { x, y, z, w } = this;
      return Object.assign(this, {
        x: x * b.w + w * b.x + y * b.z - z * b.y,
        y: y * b.w + w * b.y + z * b.x - x * b.z,
        z: z * b.w + w * b.z + x * b.y - y * b.x,
        w: w * b.w - x * b.x - y * b.y - z * b.z,
      });
    }
  }

  return { BufferAttribute, SphereGeometry, BoxGeometry, Vector3, Quaternion };
})();

if (typeof module === 'object') module.exports = LookGeometry;
