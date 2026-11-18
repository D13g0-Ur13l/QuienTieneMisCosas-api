-- ============================================================
--  ¿Quién tiene mis cosas?  ·  Esquema de base de datos (MySQL / MariaDB)
--  Compatible con XAMPP. Se puede importar desde phpMyAdmin
--  (pestaña "Importar") o ejecutarse solo al iniciar el servidor.
-- ============================================================

CREATE DATABASE IF NOT EXISTS quien_tiene_mis_cosas
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE quien_tiene_mis_cosas;

-- Personas que reciben objetos prestados
CREATE TABLE IF NOT EXISTS usuarios (
  id        INT AUTO_INCREMENT PRIMARY KEY,
  nombre    VARCHAR(100) NOT NULL,
  telefono  VARCHAR(20)  NOT NULL,
  creado_en TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_usuario (nombre, telefono)
) ENGINE=InnoDB;

-- Préstamos de objetos (fechas guardadas en UTC)
CREATE TABLE IF NOT EXISTS prestamos (
  id               INT AUTO_INCREMENT PRIMARY KEY,
  objeto           VARCHAR(120) NOT NULL,
  usuario_id       INT          NOT NULL,
  fecha_salida     DATETIME     NOT NULL,
  fecha_limite     DATETIME     NOT NULL,
  nota             VARCHAR(255) NULL,
  latitud          DECIMAL(10,7) NULL,  -- GPS: dónde se prestó el objeto
  longitud         DECIMAL(10,7) NULL,
  lugar            VARCHAR(160) NULL,   -- dirección aproximada (opcional)
  devuelto         TINYINT(1)   NOT NULL DEFAULT 0,
  fecha_devolucion DATETIME     NULL,
  creado_en        TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_prestamos_estado (devuelto, fecha_limite),
  CONSTRAINT fk_prestamo_usuario FOREIGN KEY (usuario_id)
    REFERENCES usuarios(id) ON UPDATE CASCADE ON DELETE RESTRICT
) ENGINE=InnoDB;

-- Fotos de evidencia: una al entregar y otra al recibir
CREATE TABLE IF NOT EXISTS evidencias (
  id          INT AUTO_INCREMENT PRIMARY KEY,
  prestamo_id INT          NOT NULL,
  tipo        ENUM('entrega','devolucion') NOT NULL,
  ruta        VARCHAR(255) NOT NULL,
  creado_en   TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_evidencia (prestamo_id, tipo),
  CONSTRAINT fk_evidencia_prestamo FOREIGN KEY (prestamo_id)
    REFERENCES prestamos(id) ON DELETE CASCADE
) ENGINE=InnoDB;
