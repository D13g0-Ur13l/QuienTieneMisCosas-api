// ============================================================
//  ¿Quién tiene mis cosas?  ·  API REST
//  Node.js + Express + MySQL/MariaDB (XAMPP)
// ============================================================
const express = require('express');
const cors = require('cors');
const mysql = require('mysql2/promise');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = Number(process.env.PORT) || 3000;
const DB = {
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASS || '', // XAMPP: root sin contraseña por defecto
};
const DB_NAME = 'quien_tiene_mis_cosas';
const UPLOADS = path.join(__dirname, 'uploads');
fs.mkdirSync(UPLOADS, { recursive: true });

let pool;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---------- Base de datos ----------
async function initDb() {
  // Ejecuta schema.sql (CREATE ... IF NOT EXISTS), así que es seguro repetirlo.
  const conn = await mysql.createConnection({ ...DB, multipleStatements: true });
  await conn.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
  await migrarColumnasGps(conn);
  await conn.end();
  pool = mysql.createPool({
    ...DB,
    database: DB_NAME,
    waitForConnections: true,
    connectionLimit: 10,
    timezone: 'Z', // las fechas se guardan y se leen en UTC
  });
}

// Si la tabla `prestamos` ya existía (versión sin GPS), agrega las columnas nuevas.
// Se revisa con information_schema para que funcione igual en MySQL y MariaDB.
async function migrarColumnasGps(conn) {
  const columnas = {
    latitud: 'DECIMAL(10,7) NULL AFTER nota',
    longitud: 'DECIMAL(10,7) NULL AFTER latitud',
    lugar: 'VARCHAR(160) NULL AFTER longitud',
  };
  const [filas] = await conn.query(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'prestamos'`, [DB_NAME]);
  const existentes = new Set(filas.map((f) => f.COLUMN_NAME));
  for (const [nombre, definicion] of Object.entries(columnas)) {
    if (!existentes.has(nombre)) {
      await conn.query(`ALTER TABLE ${DB_NAME}.prestamos ADD COLUMN ${nombre} ${definicion}`);
      console.log(`Base de datos actualizada: columna "${nombre}" agregada a prestamos`);
    }
  }
}

const SELECT_PRESTAMOS = `
  SELECT p.id, p.usuario_id, p.objeto, p.nota, p.devuelto, p.latitud, p.longitud, p.lugar,
         p.fecha_salida, p.fecha_limite, p.fecha_devolucion,
         u.nombre AS persona, u.telefono,
         ee.ruta AS ruta_entrega, ed.ruta AS ruta_devolucion
  FROM prestamos p
  JOIN usuarios u ON u.id = p.usuario_id
  LEFT JOIN evidencias ee ON ee.prestamo_id = p.id AND ee.tipo = 'entrega'
  LEFT JOIN evidencias ed ON ed.prestamo_id = p.id AND ed.tipo = 'devolucion'`;

// Convierte una fila SQL al formato que usa la app móvil
function aPrestamo(r, req) {
  const base = `${req.protocol}://${req.get('host')}/uploads/`;
  return {
    id: String(r.id),
    usuarioId: r.usuario_id,
    objeto: r.objeto,
    persona: r.persona,
    telefono: r.telefono,
    salida: r.fecha_salida,
    devolucion: r.fecha_limite,
    nota: r.nota || 'Sin notas aclaratorias',
    latitud: r.latitud === null ? null : Number(r.latitud),
    longitud: r.longitud === null ? null : Number(r.longitud),
    lugar: r.lugar || null,
    devuelto: !!r.devuelto,
    fechaEntregaFinal: r.fecha_devolucion,
    fotoEntrega: r.ruta_entrega ? base + r.ruta_entrega : null,
    fotoDevolucion: r.ruta_devolucion ? base + r.ruta_devolucion : null,
  };
}

async function obtenerPrestamo(id, req, conn = pool) {
  const [rows] = await conn.query(`${SELECT_PRESTAMOS} WHERE p.id = ?`, [id]);
  if (!rows.length) throw new HttpError(404, 'Préstamo no encontrado');
  return aPrestamo(rows[0], req);
}

// ---------- Utilidades de validación ----------
function texto(valor, campo, max, { requerido = true } = {}) {
  const t = typeof valor === 'string' ? valor.trim() : '';
  if (!t) {
    if (requerido) throw new HttpError(400, `El campo "${campo}" es obligatorio`);
    return null;
  }
  if (t.length > max) throw new HttpError(400, `"${campo}" no puede pasar de ${max} caracteres`);
  return t;
}

function telefonoLimpio(valor) {
  const t = String(valor || '').replace(/\D/g, '');
  if (t.length < 7 || t.length > 15) {
    throw new HttpError(400, 'El teléfono debe tener entre 7 y 15 dígitos');
  }
  return t;
}

function fecha(valor, campo) {
  const d = new Date(valor);
  if (!valor || Number.isNaN(d.getTime())) {
    throw new HttpError(400, `La fecha "${campo}" no es válida (usa formato ISO, ej. 2026-12-10T12:00:00Z)`);
  }
  return d;
}

// Devuelve { latitud, longitud, lugar } validados, o null si no se envió ubicación
function ubicacion(b) {
  if (b.latitud === undefined && b.longitud === undefined && b.lugar === undefined) return undefined;
  if (b.latitud === null || b.latitud === undefined || b.longitud === null || b.longitud === undefined) {
    return { latitud: null, longitud: null, lugar: null }; // sin ubicación
  }
  const lat = Number(b.latitud);
  const lng = Number(b.longitud);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) throw new HttpError(400, 'La latitud debe estar entre -90 y 90');
  if (!Number.isFinite(lng) || lng < -180 || lng > 180) throw new HttpError(400, 'La longitud debe estar entre -180 y 180');
  return { latitud: lat, longitud: lng, lugar: texto(b.lugar, 'lugar', 160, { requerido: false }) };
}

function entero(valor) {
  const n = Number(valor);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, 'El id debe ser un número entero positivo');
  return n;
}

// ---------- Fotos (se reciben en base64 y se guardan como archivo) ----------
function extensionDe(buf) {
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'jpg';
  if (buf.slice(1, 4).toString() === 'PNG') return 'png';
  if (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'webp';
  return null;
}

function guardarFoto(prestamoId, tipo, base64) {
  const limpio = String(base64 || '').replace(/^data:image\/[\w.+-]+;base64,/, '').replace(/\s/g, '');
  if (!limpio || !/^[A-Za-z0-9+/]+={0,2}$/.test(limpio)) {
    throw new HttpError(400, 'La foto no es un base64 válido');
  }
  const buf = Buffer.from(limpio, 'base64');
  if (buf.length > 8 * 1024 * 1024) throw new HttpError(413, 'La foto pesa más de 8 MB');
  const ext = extensionDe(buf);
  if (!ext) throw new HttpError(400, 'La foto debe ser JPG, PNG o WEBP');
  const nombre = `${prestamoId}-${tipo}-${Date.now()}.${ext}`;
  fs.writeFileSync(path.join(UPLOADS, nombre), buf);
  return nombre;
}

function borrarArchivo(nombre) {
  if (!nombre) return;
  fs.promises.unlink(path.join(UPLOADS, path.basename(nombre))).catch(() => {});
}

// Guarda (o reemplaza) la evidencia de un préstamo. Devuelve la ruta anterior, si había.
async function guardarEvidencia(conn, prestamoId, tipo, base64) {
  const [previa] = await conn.query('SELECT ruta FROM evidencias WHERE prestamo_id = ? AND tipo = ?', [prestamoId, tipo]);
  const nombre = guardarFoto(prestamoId, tipo, base64);
  await conn.query(
    `INSERT INTO evidencias (prestamo_id, tipo, ruta) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE ruta = VALUES(ruta), creado_en = CURRENT_TIMESTAMP`,
    [prestamoId, tipo, nombre]
  );
  return { nuevo: nombre, anterior: previa.length ? previa[0].ruta : null };
}

// Nombre completo sin espacios dobles: "  Grecia   Pérez " -> "Grecia Pérez"
function nombreCompleto(valor) {
  const t = texto(valor, 'nombre', 100).replace(/\s+/g, ' ');
  return t;
}

// La persona debe existir; devuelve su id
async function validarUsuario(conn, id) {
  const [rows] = await conn.query('SELECT id FROM usuarios WHERE id = ?', [id]);
  if (!rows.length) throw new HttpError(404, 'La persona seleccionada no existe');
  return id;
}

const SELECT_USUARIOS = `
  SELECT u.id, u.nombre, u.telefono,
         COUNT(p.id) AS total_prestamos,
         COALESCE(SUM(p.devuelto = 0), 0) AS pendientes
  FROM usuarios u LEFT JOIN prestamos p ON p.usuario_id = u.id`;

function aUsuario(r) {
  return { id: r.id, nombre: r.nombre, telefono: r.telefono,
           total_prestamos: Number(r.total_prestamos), pendientes: Number(r.pendientes) };
}

async function obtenerUsuario(id, conn = pool) {
  const [rows] = await conn.query(`${SELECT_USUARIOS} WHERE u.id = ? GROUP BY u.id`, [id]);
  if (!rows.length) throw new HttpError(404, 'Persona no encontrada');
  return aUsuario(rows[0]);
}

async function buscarOCrearUsuario(conn, nombre, telefono) {
  const [rows] = await conn.query('SELECT id FROM usuarios WHERE nombre = ? AND telefono = ?', [nombre, telefono]);
  if (rows.length) return rows[0].id;
  const [res] = await conn.query('INSERT INTO usuarios (nombre, telefono) VALUES (?, ?)', [nombre, telefono]);
  return res.insertId;
}

// ---------- Servidor ----------
const app = express();
app.use(cors());
app.use(express.json({ limit: '12mb' }));
app.use('/uploads', express.static(UPLOADS));

app.get('/api/health', async (req, res) => {
  await pool.query('SELECT 1');
  res.json({ ok: true, base_de_datos: DB_NAME, hora: new Date().toISOString() });
});

// GET /api/usuarios?q=grecia pe&orden=frecuentes&limite=7
// Cada palabra de q debe aparecer en el nombre o en el teléfono (sin importar mayúsculas ni acentos),
// así "grecia per" encuentra a "Grecia Pérez López" pero no a "Grecia Morales".
app.get('/api/usuarios', async (req, res) => {
  const tokens = String(req.query.q || '').trim().split(/\s+/).filter(Boolean).slice(0, 5);
  const where = tokens.map(() => '(u.nombre LIKE ? OR u.telefono LIKE ?)').join(' AND ');
  const params = tokens.flatMap((t) => {
    const patron = `%${t.replace(/[\\%_]/g, '\\$&')}%`;
    return [patron, patron];
  });
  const orden = req.query.orden === 'frecuentes' ? 'total_prestamos DESC, u.nombre ASC' : 'u.nombre ASC';
  const limite = Math.min(Math.max(parseInt(req.query.limite, 10) || 100, 1), 200);
  const [rows] = await pool.query(
    `${SELECT_USUARIOS} ${where ? 'WHERE ' + where : ''} GROUP BY u.id ORDER BY ${orden} LIMIT ${limite}`, params);
  res.json(rows.map(aUsuario));
});

// GET /api/usuarios/:id
app.get('/api/usuarios/:id', async (req, res) => {
  res.json(await obtenerUsuario(entero(req.params.id)));
});

// POST /api/usuarios  { nombre, telefono }  → registra una persona para elegirla después
app.post('/api/usuarios', async (req, res) => {
  const b = req.body || {};
  const nombre = nombreCompleto(b.nombre);
  const telefono = telefonoLimpio(b.telefono);
  const [r] = await pool.query('INSERT INTO usuarios (nombre, telefono) VALUES (?, ?)', [nombre, telefono]);
  res.status(201).json(await obtenerUsuario(r.insertId));
});

// PUT /api/usuarios/:id  → corrige nombre o teléfono (se refleja en todos sus préstamos)
app.put('/api/usuarios/:id', async (req, res) => {
  const id = entero(req.params.id);
  const b = req.body || {};
  const sets = [];
  const params = [];
  if (b.nombre !== undefined) { sets.push('nombre = ?'); params.push(nombreCompleto(b.nombre)); }
  if (b.telefono !== undefined) { sets.push('telefono = ?'); params.push(telefonoLimpio(b.telefono)); }
  if (!sets.length) throw new HttpError(400, 'No enviaste ningún campo para editar');
  const [r] = await pool.query(`UPDATE usuarios SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
  if (!r.affectedRows) throw new HttpError(404, 'Persona no encontrada');
  res.json(await obtenerUsuario(id));
});

// DELETE /api/usuarios/:id            → solo si no tiene préstamos registrados
// DELETE /api/usuarios/:id?forzar=1    → elimina también sus préstamos y fotos (para corregir un registro equivocado)
app.delete('/api/usuarios/:id', async (req, res) => {
  const id = entero(req.params.id);
  const forzar = ['1', 'true', 'si'].includes(String(req.query.forzar || '').toLowerCase());
  const conn = await pool.getConnection();
  let fotos = [];
  let eliminados = 0;
  try {
    await conn.beginTransaction();
    const [u] = await conn.query('SELECT id FROM usuarios WHERE id = ? FOR UPDATE', [id]);
    if (!u.length) throw new HttpError(404, 'Persona no encontrada');
    const [cuenta] = await conn.query('SELECT COUNT(*) AS n FROM prestamos WHERE usuario_id = ?', [id]);
    const n = Number(cuenta[0].n);
    if (n > 0 && !forzar) {
      throw new HttpError(409, `No se puede eliminar: tiene ${n} préstamo(s) registrado(s). Elimínalos primero o confirma eliminarla junto con sus préstamos.`);
    }
    if (n > 0) {
      const [rutas] = await conn.query(
        'SELECT e.ruta FROM evidencias e JOIN prestamos p ON p.id = e.prestamo_id WHERE p.usuario_id = ?', [id]);
      fotos = rutas;
      const [d] = await conn.query('DELETE FROM prestamos WHERE usuario_id = ?', [id]); // las evidencias se borran en cascada
      eliminados = d.affectedRows;
    }
    await conn.query('DELETE FROM usuarios WHERE id = ?', [id]);
    await conn.commit();
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
  fotos.forEach((f) => borrarArchivo(f.ruta));
  res.json({ ok: true, mensaje: 'Persona eliminada', prestamos_eliminados: eliminados });
});

// GET /api/prestamos?estado=pendientes|vencidos|devueltos&q=texto
app.get('/api/prestamos', async (req, res) => {
  const where = [];
  const params = [];
  const { estado, q, usuarioId } = req.query;
  if (usuarioId !== undefined) { where.push('p.usuario_id = ?'); params.push(entero(usuarioId)); }
  if (estado === 'pendientes') where.push('p.devuelto = 0');
  else if (estado === 'devueltos') where.push('p.devuelto = 1');
  else if (estado === 'vencidos') where.push('p.devuelto = 0 AND p.fecha_limite < UTC_TIMESTAMP()');
  else if (estado) throw new HttpError(400, 'estado debe ser pendientes, vencidos o devueltos');
  if (typeof q === 'string' && q.trim()) {
    where.push('(p.objeto LIKE ? OR u.nombre LIKE ?)');
    params.push(`%${q.trim()}%`, `%${q.trim()}%`);
  }
  const sql = `${SELECT_PRESTAMOS} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
               ORDER BY p.devuelto ASC, p.fecha_limite ASC`;
  const [rows] = await pool.query(sql, params);
  res.json(rows.map((r) => aPrestamo(r, req)));
});

// GET /api/prestamos/:id
app.get('/api/prestamos/:id', async (req, res) => {
  res.json(await obtenerPrestamo(entero(req.params.id), req));
});

// POST /api/prestamos  → crea préstamo (y la persona si no existe)
app.post('/api/prestamos', async (req, res) => {
  const b = req.body || {};
  const objeto = texto(b.objeto, 'objeto', 120);
  // Si llega usuarioId se usa una persona ya registrada; si no, se busca o crea por nombre y teléfono
  const personaGuardada = b.usuarioId !== undefined && b.usuarioId !== null;
  const persona = personaGuardada ? null : nombreCompleto(b.persona);
  const telefono = personaGuardada ? null : telefonoLimpio(b.telefono);
  const nota = texto(b.nota, 'nota', 255, { requerido: false });
  const salida = b.salida ? fecha(b.salida, 'salida') : new Date();
  const limite = fecha(b.devolucion, 'devolucion');
  if (limite < salida) throw new HttpError(400, 'La devolución no puede ser antes de la salida');
  const ubi = ubicacion(b) || { latitud: null, longitud: null, lugar: null };

  const conn = await pool.getConnection();
  let archivoNuevo = null;
  try {
    await conn.beginTransaction();
    const usuarioId = personaGuardada
      ? await validarUsuario(conn, entero(b.usuarioId))
      : await buscarOCrearUsuario(conn, persona, telefono);
    const [r] = await conn.query(
      `INSERT INTO prestamos (objeto, usuario_id, fecha_salida, fecha_limite, nota, latitud, longitud, lugar)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [objeto, usuarioId, salida, limite, nota, ubi.latitud, ubi.longitud, ubi.lugar]
    );
    if (b.fotoBase64) archivoNuevo = (await guardarEvidencia(conn, r.insertId, 'entrega', b.fotoBase64)).nuevo;
    await conn.commit();
    res.status(201).json(await obtenerPrestamo(r.insertId, req, conn));
  } catch (e) {
    await conn.rollback();
    borrarArchivo(archivoNuevo);
    throw e;
  } finally {
    conn.release();
  }
});

// PUT /api/prestamos/:id  → edita datos (solo los campos enviados)
app.put('/api/prestamos/:id', async (req, res) => {
  const id = entero(req.params.id);
  const b = req.body || {};
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [actual] = await conn.query(
      `SELECT p.fecha_salida, u.nombre, u.telefono FROM prestamos p
       JOIN usuarios u ON u.id = p.usuario_id WHERE p.id = ? FOR UPDATE`, [id]);
    if (!actual.length) throw new HttpError(404, 'Préstamo no encontrado');

    const sets = [];
    const params = [];
    if (b.objeto !== undefined) { sets.push('objeto = ?'); params.push(texto(b.objeto, 'objeto', 120)); }
    if (b.nota !== undefined) { sets.push('nota = ?'); params.push(texto(b.nota, 'nota', 255, { requerido: false })); }
    if (b.devolucion !== undefined) {
      const limite = fecha(b.devolucion, 'devolucion');
      if (limite < new Date(actual[0].fecha_salida)) throw new HttpError(400, 'La devolución no puede ser antes de la salida');
      sets.push('fecha_limite = ?'); params.push(limite);
    }
    const ubi = ubicacion(b);
    if (ubi !== undefined) {
      sets.push('latitud = ?', 'longitud = ?', 'lugar = ?');
      params.push(ubi.latitud, ubi.longitud, ubi.lugar);
    }
    if (b.usuarioId !== undefined && b.usuarioId !== null) {
      sets.push('usuario_id = ?'); params.push(await validarUsuario(conn, entero(b.usuarioId)));
    } else if (b.persona !== undefined || b.telefono !== undefined) {
      const nombre = b.persona !== undefined ? nombreCompleto(b.persona) : actual[0].nombre;
      const tel = b.telefono !== undefined ? telefonoLimpio(b.telefono) : actual[0].telefono;
      sets.push('usuario_id = ?'); params.push(await buscarOCrearUsuario(conn, nombre, tel));
    }
    if (!sets.length) throw new HttpError(400, 'No enviaste ningún campo para editar');
    await conn.query(`UPDATE prestamos SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
    await conn.commit();
    res.json(await obtenerPrestamo(id, req, conn));
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
});

// PATCH /api/prestamos/:id/devolver  → marca como devuelto (foto opcional)
app.patch('/api/prestamos/:id/devolver', async (req, res) => {
  const id = entero(req.params.id);
  const conn = await pool.getConnection();
  let archivoNuevo = null;
  let archivoViejo = null;
  try {
    await conn.beginTransaction();
    const [rows] = await conn.query('SELECT devuelto FROM prestamos WHERE id = ? FOR UPDATE', [id]);
    if (!rows.length) throw new HttpError(404, 'Préstamo no encontrado');
    if (rows[0].devuelto) throw new HttpError(409, 'Este préstamo ya fue marcado como devuelto');
    await conn.query('UPDATE prestamos SET devuelto = 1, fecha_devolucion = UTC_TIMESTAMP() WHERE id = ?', [id]);
    if (req.body && req.body.fotoBase64) {
      const ev = await guardarEvidencia(conn, id, 'devolucion', req.body.fotoBase64);
      archivoNuevo = ev.nuevo;
      archivoViejo = ev.anterior;
    }
    await conn.commit();
    borrarArchivo(archivoViejo);
    res.json(await obtenerPrestamo(id, req, conn));
  } catch (e) {
    await conn.rollback();
    borrarArchivo(archivoNuevo);
    throw e;
  } finally {
    conn.release();
  }
});

// POST /api/prestamos/:id/evidencias  { tipo: "entrega" | "devolucion", fotoBase64 }
app.post('/api/prestamos/:id/evidencias', async (req, res) => {
  const id = entero(req.params.id);
  const { tipo, fotoBase64 } = req.body || {};
  if (!['entrega', 'devolucion'].includes(tipo)) throw new HttpError(400, 'tipo debe ser "entrega" o "devolucion"');
  if (!fotoBase64) throw new HttpError(400, 'Falta fotoBase64');
  await obtenerPrestamo(id, req); // 404 si no existe
  const conn = await pool.getConnection();
  try {
    const ev = await guardarEvidencia(conn, id, tipo, fotoBase64);
    borrarArchivo(ev.anterior);
    res.status(201).json(await obtenerPrestamo(id, req, conn));
  } finally {
    conn.release();
  }
});

// DELETE /api/prestamos/:id  → elimina el préstamo y sus fotos
app.delete('/api/prestamos/:id', async (req, res) => {
  const id = entero(req.params.id);
  const [fotos] = await pool.query('SELECT ruta FROM evidencias WHERE prestamo_id = ?', [id]);
  const [r] = await pool.query('DELETE FROM prestamos WHERE id = ?', [id]);
  if (!r.affectedRows) throw new HttpError(404, 'Préstamo no encontrado');
  fotos.forEach((f) => borrarArchivo(f.ruta));
  res.json({ ok: true, mensaje: 'Préstamo eliminado' });
});

app.use((req, res) => res.status(404).json({ error: 'Ruta no encontrada' }));

app.use((err, req, res, next) => {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'La petición es demasiado grande' });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'El cuerpo no es un JSON válido' });
  if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'Ya existe una persona con ese nombre y teléfono' });
  if (err.code === 'ER_ROW_IS_REFERENCED_2') return res.status(409).json({ error: 'No se puede eliminar: la persona tiene préstamos registrados' });
  console.error(err);
  res.status(500).json({ error: 'Error interno del servidor' });
});

initDb()
  .then(() => {
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`\nAPI lista en http://localhost:${PORT}/api  (base de datos: ${DB_NAME})`);
      const ips = Object.values(os.networkInterfaces()).flat()
        .filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
      if (ips.length) console.log(`Desde el celular usa:  ${ips.map((ip) => `http://${ip}:${PORT}/api`).join('   o   ')}\n`);
    });
  })
  .catch((e) => {
    console.error('\nNo se pudo conectar con MySQL en', `${DB.host}:${DB.port}`);
    console.error('Revisa que MySQL esté en verde (Start) en el panel de XAMPP.');
    console.error('Detalle:', e.code || e.message, '\n');
    process.exit(1);
  });
