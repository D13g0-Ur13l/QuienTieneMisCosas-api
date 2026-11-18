# API REST — ¿Quién tiene mis cosas?

Node.js + Express + MySQL (XAMPP).

## Cómo iniciarla
1. Abre el **panel de XAMPP** y presiona **Start** en **MySQL** (Apache no hace falta).
2. En CMD, dentro de esta carpeta `backend`:
   ```
   npm install
   npm start
   ```
3. Debe decir `API lista en http://localhost:3000/api`. La base de datos
   `quien_tiene_mis_cosas` y sus tablas se crean solas (también puedes importar
   `schema.sql` desde phpMyAdmin → Importar).
4. Si Windows pregunta por el Firewall, elige **Permitir acceso** (redes privadas).

Si tu MySQL tiene contraseña: `set DB_PASS=tucontraseña` antes de `npm start`.

## Endpoints
| Método | Ruta | Qué hace |
|---|---|---|
| GET | /api/health | Comprueba API y base de datos |
| GET | /api/prestamos?estado=pendientes\|vencidos\|devueltos&q=texto | Lista y filtra |
| GET | /api/prestamos/:id | Un préstamo |
| POST | /api/prestamos | Crea préstamo (y la persona si es nueva) |
| PUT | /api/prestamos/:id | Edita objeto, persona, teléfono, fecha o nota |
| PATCH | /api/prestamos/:id/devolver | Marca como devuelto (foto opcional) |
| POST | /api/prestamos/:id/evidencias | Sube la foto de entrega o devolución |
| DELETE | /api/prestamos/:id | Elimina el préstamo y sus fotos |
| GET | /api/usuarios | Personas con su conteo de préstamos |

Las pruebas para Postman están en `QuienTieneMisCosas.postman_collection.json`
(Postman → Import).
