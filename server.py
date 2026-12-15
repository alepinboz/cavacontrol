import json
import traceback
import os
import datetime
from bottle import Bottle, request, response, static_file, run, BaseRequest

# Set maximum request body size to 50 MB to support large CSV sync payloads
BaseRequest.MEMFILE_MAX = 50 * 1024 * 1024

app = Bottle()

PORT = int(os.environ.get('PORT', 3001))
HOST = os.environ.get('HOST', '0.0.0.0' if os.environ.get('PORT') else 'localhost')

DATABASE_URL = os.environ.get('DATABASE_URL') or os.environ.get('SQL_CONN_STR') or ""

IS_POSTGRES = False
if DATABASE_URL and (DATABASE_URL.startswith('postgres://') or DATABASE_URL.startswith('postgresql://')):
    IS_POSTGRES = True
    if DATABASE_URL.startswith('postgres://'):
        DATABASE_URL = DATABASE_URL.replace('postgres://', 'postgresql://', 1)

def safe_float(val, default=0.0):
    if val is None or val == '':
        return float(default)
    try:
        return float(val)
    except Exception:
        return float(default)

def safe_int(val, default=0):
    if val is None or val == '':
        return int(default)
    try:
        return int(val)
    except Exception:
        return int(default)

def safe_str(val, max_len=None):
    if val is None:
        s = ''
    else:
        s = str(val)
    s = s.replace('\x00', '')
    try:
        s = s.encode('utf-8', 'ignore').decode('utf-8', 'ignore')
    except Exception:
        pass
    if max_len:
        return s[:max_len]
    return s

def deduplicate_rows_by_id(rows_list, id_index=0):
    seen_ids = set()
    unique_rows = []
    for r in rows_list:
        row_id = r[id_index]
        if not row_id:
            continue
        if row_id in seen_ids:
            r_list = list(r)
            row_id = f"{row_id}-{len(seen_ids)+1}"
            r_list[id_index] = row_id
            r = tuple(r_list)
        seen_ids.add(row_id)
        unique_rows.append(r)
    return unique_rows

def get_db():
    if IS_POSTGRES:
        import psycopg2
        url = DATABASE_URL
        if 'sslmode' not in url.lower():
            url += '?sslmode=require' if '?' not in url else '&sslmode=require'
        conn = psycopg2.connect(url)
        try:
            conn.set_client_encoding('UTF8')
        except Exception:
            pass
        return conn
    else:
        import pyodbc
        conn_str = DATABASE_URL or (
            "DRIVER={ODBC Driver 17 for SQL Server};"
            "SERVER=. ;"
            "DATABASE=CavaControlDB;"
            "TRUSTED_CONNECTION=yes;"
        )
        conn = pyodbc.connect(conn_str, autocommit=False)
        try:
            conn.setdecoding(pyodbc.SQL_CHAR, encoding='utf-8')
            conn.setdecoding(pyodbc.SQL_WCHAR, encoding='utf-8')
            conn.setencoding(encoding='utf-8')
        except Exception:
            pass
        return conn

def db_execute(cursor, query, params=None):
    if IS_POSTGRES:
        query_pg = query.replace('?', '%s')
        if params is not None:
            cursor.execute(query_pg, params)
        else:
            cursor.execute(query_pg)
    else:
        if params is not None:
            cursor.execute(query, params)
        else:
            cursor.execute(query)

def db_executemany(cursor, query, params_list):
    if not params_list:
        return
    if IS_POSTGRES:
        query_pg = query.replace('?', '%s')
        try:
            import psycopg2.extras
            psycopg2.extras.execute_batch(cursor, query_pg, params_list, page_size=200)
        except Exception as e:
            print("Fallback execute_batch warning:", e)
            for p in params_list:
                cursor.execute(query_pg, p)
    else:
        cursor.fast_executemany = True
        cursor.executemany(query, params_list)

def init_postgres_tables_if_needed():
    if not IS_POSTGRES:
        return
    try:
        conn = get_db()
        cursor = conn.cursor()
        schema_sql = """
        CREATE TABLE IF NOT EXISTS Usuarios (id VARCHAR(100) PRIMARY KEY, nombre VARCHAR(150) NOT NULL, email VARCHAR(255) NOT NULL UNIQUE, password VARCHAR(255) NOT NULL, rol VARCHAR(50) NOT NULL DEFAULT 'Admin', fecha_creacion VARCHAR(50));
        CREATE TABLE IF NOT EXISTS Proveedores (id VARCHAR(100) PRIMARY KEY, nombre VARCHAR(255) NOT NULL, telefono VARCHAR(100), email VARCHAR(255));
        CREATE TABLE IF NOT EXISTS Articulos (id VARCHAR(100) PRIMARY KEY, bodega VARCHAR(255) NOT NULL, etiqueta VARCHAR(255) NOT NULL, cepa VARCHAR(255) NOT NULL, uxb INT NOT NULL DEFAULT 6);
        CREATE TABLE IF NOT EXISTS ArticuloProveedores (articulo_id VARCHAR(100) NOT NULL, proveedor_id VARCHAR(100) NOT NULL, PRIMARY KEY (articulo_id, proveedor_id));
        CREATE TABLE IF NOT EXISTS Membresias (id VARCHAR(100) PRIMARY KEY, tipo VARCHAR(100) NOT NULL DEFAULT 'Selección', codigo VARCHAR(50) NOT NULL, descripcion VARCHAR(255) NOT NULL, fecha_desde VARCHAR(20), fecha_hasta VARCHAR(20), precio DOUBLE PRECISION NOT NULL DEFAULT 0, ganancia DOUBLE PRECISION NOT NULL DEFAULT 40);
        CREATE TABLE IF NOT EXISTS MembresiaItems (membresia_id VARCHAR(100) NOT NULL, articulo_id VARCHAR(100) NOT NULL, cantidad INT NOT NULL DEFAULT 1, PRIMARY KEY (membresia_id, articulo_id));
        CREATE TABLE IF NOT EXISTS Clientes (id VARCHAR(100) PRIMARY KEY, nombre VARCHAR(150) NOT NULL, apellido VARCHAR(150) NOT NULL, telefono VARCHAR(100), provincia VARCHAR(100), localidad VARCHAR(100), direccion VARCHAR(255), membresia_id VARCHAR(100));
        CREATE TABLE IF NOT EXISTS Entradas (id VARCHAR(100) PRIMARY KEY, numero_compra INT NOT NULL, articulo_id VARCHAR(100) NOT NULL, cepa VARCHAR(255), proveedor_id VARCHAR(100) NOT NULL, cantidad_cajas INT NOT NULL, unidades_sumadas INT NOT NULL, precio_caja DOUBLE PRECISION NOT NULL, costo_adicional DOUBLE PRECISION NOT NULL DEFAULT 0, fecha VARCHAR(20), precio_venta_publico DOUBLE PRECISION NOT NULL DEFAULT 0, precio_venta_club DOUBLE PRECISION NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS Salidas (id VARCHAR(100) PRIMARY KEY, fecha VARCHAR(50), cliente_id VARCHAR(100) NOT NULL, tipo_venta VARCHAR(50) NOT NULL, articulo_id VARCHAR(100) NOT NULL, membresia_id VARCHAR(100), cantidad_botellas INT NOT NULL, detalle VARCHAR(255), precio_unitario DOUBLE PRECISION NOT NULL DEFAULT 0, precio_venta_publico DOUBLE PRECISION NOT NULL DEFAULT 0, precio_venta_club DOUBLE PRECISION NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS AuditoriaLogs (id VARCHAR(100) PRIMARY KEY, fecha_hora VARCHAR(50) NOT NULL, usuario VARCHAR(255) NOT NULL, modulo VARCHAR(100) NOT NULL, accion VARCHAR(100) NOT NULL, detalle TEXT);

        ALTER TABLE Membresias ADD COLUMN IF NOT EXISTS tipo VARCHAR(100) DEFAULT 'Selección';
        ALTER TABLE Membresias ADD COLUMN IF NOT EXISTS precio DOUBLE PRECISION DEFAULT 0;
        ALTER TABLE Entradas ADD COLUMN IF NOT EXISTS costo_adicional DOUBLE PRECISION DEFAULT 0;
        ALTER TABLE Entradas ADD COLUMN IF NOT EXISTS fecha VARCHAR(20);
        ALTER TABLE Entradas ADD COLUMN IF NOT EXISTS precio_venta_publico DOUBLE PRECISION DEFAULT 0;
        ALTER TABLE Entradas ADD COLUMN IF NOT EXISTS precio_venta_club DOUBLE PRECISION DEFAULT 0;
        ALTER TABLE Entradas ADD COLUMN IF NOT EXISTS unidad_entrada VARCHAR(50) DEFAULT 'CAJA';
        ALTER TABLE Salidas ADD COLUMN IF NOT EXISTS fecha VARCHAR(50);
        ALTER TABLE Salidas ADD COLUMN IF NOT EXISTS detalle VARCHAR(255);
        ALTER TABLE Salidas ADD COLUMN IF NOT EXISTS precio_unitario DOUBLE PRECISION DEFAULT 0;
        ALTER TABLE Salidas ADD COLUMN IF NOT EXISTS precio_venta_publico DOUBLE PRECISION DEFAULT 0;
        ALTER TABLE Salidas ADD COLUMN IF NOT EXISTS precio_venta_club DOUBLE PRECISION DEFAULT 0;
        ALTER TABLE Salidas ADD COLUMN IF NOT EXISTS costo_total_fifo DOUBLE PRECISION DEFAULT 0;
        ALTER TABLE Salidas ADD COLUMN IF NOT EXISTS ganancia_nominal DOUBLE PRECISION DEFAULT 0;
        ALTER TABLE Salidas ADD COLUMN IF NOT EXISTS lotes_detalle TEXT;
        ALTER TABLE Salidas ADD COLUMN IF NOT EXISTS pagado BOOLEAN DEFAULT TRUE;
        ALTER TABLE Salidas ADD COLUMN IF NOT EXISTS entregado BOOLEAN DEFAULT TRUE;
        ALTER TABLE Clientes ADD COLUMN IF NOT EXISTS contacto VARCHAR(255);
        ALTER TABLE Clientes ADD COLUMN IF NOT EXISTS fecha_nacimiento VARCHAR(20);
        ALTER TABLE Usuarios ADD COLUMN IF NOT EXISTS rol VARCHAR(50) DEFAULT 'Admin';
        ALTER TABLE Usuarios ADD COLUMN IF NOT EXISTS fecha_creacion VARCHAR(50);
        ALTER TABLE Articulos ADD COLUMN IF NOT EXISTS no_reponer BOOLEAN DEFAULT FALSE;

        ALTER TABLE IF EXISTS Usuarios ENABLE ROW LEVEL SECURITY;
        ALTER TABLE IF EXISTS Proveedores ENABLE ROW LEVEL SECURITY;
        ALTER TABLE IF EXISTS Articulos ENABLE ROW LEVEL SECURITY;
        ALTER TABLE IF EXISTS ArticuloProveedores ENABLE ROW LEVEL SECURITY;
        ALTER TABLE IF EXISTS Membresias ENABLE ROW LEVEL SECURITY;
        ALTER TABLE IF EXISTS MembresiaItems ENABLE ROW LEVEL SECURITY;
        ALTER TABLE IF EXISTS Clientes ENABLE ROW LEVEL SECURITY;
        ALTER TABLE IF EXISTS Entradas ENABLE ROW LEVEL SECURITY;
        ALTER TABLE IF EXISTS Salidas ENABLE ROW LEVEL SECURITY;
        ALTER TABLE IF EXISTS AuditoriaLogs ENABLE ROW LEVEL SECURITY;
        """
        cursor.execute(schema_sql)
        conn.commit()
        conn.close()
        print("Tablas de PostgreSQL (Supabase/Neon) inicializadas automáticamente con migraciones.")
    except Exception as e:
        print("Aviso inicializando tablas PostgreSQL:", e)

# Auto-initialize PostgreSQL tables if connected to PostgreSQL
init_postgres_tables_if_needed()

def enable_cors(fn):
    def _enable_cors(*args, **kwargs):
        response.headers['Access-Control-Allow-Origin'] = '*'
        response.headers['Access-Control-Allow-Methods'] = 'GET, POST, PUT, DELETE, OPTIONS'
        response.headers['Access-Control-Allow-Headers'] = 'Origin, Accept, Content-Type, X-Requested-With'
        if request.method == 'OPTIONS':
            return {}
        return fn(*args, **kwargs)
    return _enable_cors

# --- API ENDPOINTS ---

@app.route('/api/health', method=['GET', 'OPTIONS'])
@enable_cors
def health():
    conn = None
    try:
        conn = get_db()
        db_type = "Supabase / PostgreSQL (Nube)" if IS_POSTGRES else "SQL Server 2019 (CavaControlDB)"
        db_host = ""
        if IS_POSTGRES and DATABASE_URL:
            from urllib.parse import urlparse
            parsed = urlparse(DATABASE_URL)
            db_host = parsed.hostname or ""
        return {"status": "ok", "db": db_type, "host": db_host}
    except Exception as e:
        response.status = 500
        return {"status": "error", "message": str(e)}
    finally:
        if conn:
            try:
                conn.close()
            except Exception:
                pass

@app.route('/api/auth/login', method=['POST', 'OPTIONS'])
@enable_cors
def auth_login():
    conn = None
    try:
        data = request.json or json.loads(request.body.read().decode('utf-8'))
        email = (data.get('email') or '').strip().lower()
        password = (data.get('password') or '').strip()

        if not email or not password:
            response.status = 400
            return {"success": False, "message": "Debe ingresar correo y contraseña."}

        conn = get_db()
        cursor = conn.cursor()
        db_execute(cursor, "SELECT * FROM Usuarios")
        rows = cursor.fetchall()
        col_names = [desc[0].lower() for desc in cursor.description] if cursor.description else []

        email_idx = col_names.index('email') if 'email' in col_names else 2
        pass_idx = col_names.index('password') if 'password' in col_names else 3
        id_idx = col_names.index('id') if 'id' in col_names else 0
        nombre_idx = col_names.index('nombre') if 'nombre' in col_names else 1
        rol_idx = col_names.index('rol') if 'rol' in col_names else 4

        email_found = False
        matched_user = None

        for r in rows:
            u_email = str(r[email_idx] or '').strip().lower()
            u_pass = str(r[pass_idx] or '').strip()
            if u_email == email:
                email_found = True
                if u_pass == password:
                    matched_user = {
                        "id": str(r[id_idx]),
                        "nombre": str(r[nombre_idx]),
                        "email": str(r[email_idx]),
                        "rol": str(r[rol_idx]) if rol_idx < len(r) else 'Admin'
                    }
                    break

        if matched_user:
            return {"success": True, "user": matched_user}
        elif not email_found:
            response.status = 404
            return {"success": False, "message": "USUARIO INEXISTENTE: El correo electrónico ingresado no existe en la base de datos."}
        else:
            response.status = 401
            return {"success": False, "message": "CONTRASEÑA ERRÓNEA: La contraseña ingresada es incorrecta."}
    except Exception as e:
        print("ERROR login:", traceback.format_exc())
        response.status = 500
        return {"success": False, "message": f"ERROR DE BASE DE DATOS: {str(e)}"}
    finally:
        if conn:
            try:
                conn.close()
            except Exception:
                pass

@app.route('/api/auth/register', method=['POST', 'OPTIONS'])
@enable_cors
def auth_register():
    conn = None
    try:
        data = request.json or json.loads(request.body.read().decode('utf-8'))
        nombre = (data.get('nombre') or '').strip()
        email = (data.get('email') or '').strip().lower()
        password = (data.get('password') or '').strip()

        if not nombre or not email or not password:
            response.status = 400
            return {"success": False, "message": "Todos los campos son obligatorios."}

        conn = get_db()
        cursor = conn.cursor()
        db_execute(cursor, "SELECT COUNT(*) FROM Usuarios WHERE LOWER(email) = ?", (email,))
        if cursor.fetchone()[0] > 0:
            response.status = 400
            return {"success": False, "message": "El correo ya se encuentra registrado."}

        user_id = f"usr-{int(datetime.datetime.now().timestamp()*1000)}"
        db_execute(
            cursor,
            "INSERT INTO Usuarios (id, nombre, email, password, rol, fecha_creacion) VALUES (?, ?, ?, ?, ?, ?)",
            (user_id, nombre, email, password, 'Usuario', datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"))
        )
        conn.commit()

        return {
            "success": True,
            "user": {
                "id": user_id,
                "nombre": nombre,
                "email": email,
                "rol": "Usuario"
            }
        }
    except Exception as e:
        print("ERROR register:", traceback.format_exc())
        response.status = 500
        return {"success": False, "message": str(e)}
    finally:
        if conn:
            try:
                conn.close()
            except Exception:
                pass

@app.route('/api/db', method=['GET', 'OPTIONS'])
@enable_cors
def get_full_state():
    conn = None
    try:
        conn = get_db()
        cursor = conn.cursor()

        # Usuarios
        db_execute(cursor, "SELECT * FROM Usuarios")
        usr_rows = cursor.fetchall()
        usr_cols = [desc[0].lower() for desc in cursor.description] if cursor.description else []
        
        u_id = usr_cols.index('id') if 'id' in usr_cols else 0
        u_nom = usr_cols.index('nombre') if 'nombre' in usr_cols else 1
        u_em = usr_cols.index('email') if 'email' in usr_cols else 2
        u_pw = usr_cols.index('password') if 'password' in usr_cols else 3
        u_rl = usr_cols.index('rol') if 'rol' in usr_cols else 4
        u_fc = usr_cols.index('fecha_creacion') if 'fecha_creacion' in usr_cols else 5

        usuarios = [{
            "id": str(r[u_id]),
            "nombre": str(r[u_nom]),
            "email": str(r[u_em]),
            "password": str(r[u_pw]),
            "rol": str(r[u_rl]) if u_rl < len(r) else 'Admin',
            "fechaCreacion": str(r[u_fc] if u_fc < len(r) else '')
        } for r in usr_rows]

        # Proveedores
        db_execute(cursor, "SELECT id, nombre, telefono, email FROM Proveedores")
        proveedores = [{"id": str(r[0]), "nombre": str(r[1]), "telefono": str(r[2] or ''), "email": str(r[3] or '')} for r in cursor.fetchall()]

        # Articulos + Proveedores
        db_execute(cursor, "SELECT id, bodega, etiqueta, cepa, uxb, no_reponer FROM Articulos")
        articulos_rows = cursor.fetchall()
        
        db_execute(cursor, "SELECT articulo_id, proveedor_id FROM ArticuloProveedores")
        art_provs_map = {}
        for r in cursor.fetchall():
            art_provs_map.setdefault(str(r[0]), []).append(str(r[1]))

        articulos = []
        for r in articulos_rows:
            art_id = str(r[0])
            articulos.append({
                "id": art_id,
                "bodega": str(r[1]),
                "etiqueta": str(r[2]),
                "cepa": str(r[3]),
                "uxb": int(r[4]),
                "noReponer": bool(r[5]) if len(r) > 5 and r[5] is not None else False,
                "proveedoresIds": art_provs_map.get(art_id, [])
            })

        # Membresias + Items + Tipo + Precio
        db_execute(cursor, "SELECT id, codigo, descripcion, fecha_desde, fecha_hasta, ganancia, tipo, precio FROM Membresias")
        membresias_rows = cursor.fetchall()

        db_execute(cursor, "SELECT membresia_id, articulo_id, cantidad FROM MembresiaItems")
        memb_items_map = {}
        for r in cursor.fetchall():
            memb_items_map.setdefault(str(r[0]), []).append({"articuloId": str(r[1]), "cantidad": int(r[2])})

        membresias = []
        for r in membresias_rows:
            m_id = str(r[0])
            membresias.append({
                "id": m_id,
                "codigo": str(r[1]),
                "descripcion": str(r[2]),
                "fechaDesde": str(r[3] or ''),
                "fechaHasta": str(r[4] or ''),
                "ganancia": float(r[5] or 0),
                "tipo": str(r[6] or 'Selección') if len(r) > 6 else 'Selección',
                "precio": float(r[7] or 0) if len(r) > 7 else 0,
                "items": memb_items_map.get(m_id, [])
            })

        # Clientes
        db_execute(cursor, "SELECT id, nombre, apellido, telefono, provincia, localidad, direccion, membresia_id, contacto, fecha_nacimiento FROM Clientes")
        clientes = [{
            "id": str(r[0]), "nombre": str(r[1]), "apellido": str(r[2]), "telefono": str(r[3] or ''),
            "provincia": str(r[4] or ''), "localidad": str(r[5] or ''), "direccion": str(r[6] or ''), "membresiaId": str(r[7] or ''),
            "contacto": str(r[8] or '') if len(r) > 8 and r[8] is not None else '',
            "fechaNacimiento": str(r[9] or '') if len(r) > 9 and r[9] is not None else ''
        } for r in cursor.fetchall()]

        # Entradas
        db_execute(cursor, "SELECT id, numero_compra, articulo_id, cepa, proveedor_id, cantidad_cajas, unidades_sumadas, precio_caja, costo_adicional, fecha, precio_venta_publico, precio_venta_club, unidad_entrada FROM Entradas")
        entradas = [{
            "id": str(r[0]), "numeroCompra": int(r[1]), "articuloId": str(r[2]), "cepa": str(r[3] or ''),
            "proveedorId": str(r[4]), "cantidadCajas": int(r[5]), "unidadesSumadas": int(r[6]),
            "precioCaja": float(r[7] or 0), "costoAdicionalCaja": float(r[8] or 0) if len(r) > 8 else 0, "fecha": str(r[9] or '') if len(r) > 9 else '',
            "precioVentaPublico": float(r[10] or 0) if len(r) > 10 else 0,
            "precioVentaClub": float(r[11] or 0) if len(r) > 11 else 0,
            "unidadEntrada": str(r[12] or 'CAJA') if len(r) > 12 else 'CAJA'
        } for r in cursor.fetchall()]

        # Salidas
        db_execute(cursor, "SELECT id, fecha, cliente_id, tipo_venta, articulo_id, membresia_id, cantidad_botellas, detalle, precio_unitario, precio_venta_publico, precio_venta_club, costo_total_fifo, ganancia_nominal, lotes_detalle, pagado, entregado FROM Salidas")
        salidas = [{
            "id": str(r[0]), "fecha": str(r[1] or ''), "clienteId": str(r[2]), "tipoVenta": str(r[3]),
            "articuloId": str(r[4]), "membresiaId": str(r[5] or ''), "cantidadBotellas": int(r[6]), "detalle": str(r[7] or ''),
            "precioUnitario": float(r[8] or 0) if len(r) > 8 and r[8] is not None else 0.0,
            "precioVentaPublico": float(r[9] or 0) if len(r) > 9 and r[9] is not None else 0.0,
            "precioVentaClub": float(r[10] or 0) if len(r) > 10 and r[10] is not None else 0.0,
            "costoTotalFifo": float(r[11] or 0) if len(r) > 11 and r[11] is not None else 0.0,
            "gananciaNominal": float(r[12] or 0) if len(r) > 12 and r[12] is not None else 0.0,
            "lotesDetalle": str(r[13] or '') if len(r) > 13 and r[13] is not None else '',
            "pagado": bool(r[14]) if len(r) > 14 and r[14] is not None else True,
            "entregado": bool(r[15]) if len(r) > 15 and r[15] is not None else True
        } for r in cursor.fetchall()]

        # AuditoriaLogs
        db_execute(cursor, "SELECT id, fecha_hora, usuario, modulo, accion, detalle FROM AuditoriaLogs ORDER BY fecha_hora DESC")
        auditoriaLogs = [{
            "id": str(r[0]), "fechaHora": str(r[1]), "usuario": str(r[2]), "modulo": str(r[3]), "accion": str(r[4]), "detalle": str(r[5] or '')
        } for r in cursor.fetchall()]

        return {
          "usuarios": usuarios,
          "proveedores": proveedores,
          "articulos": articulos,
          "membresias": membresias,
          "clientes": clientes,
          "entradas": entradas,
          "salidas": salidas,
          "auditoriaLogs": auditoriaLogs
        }
    except Exception as e:
        print("ERROR get_full_state:", traceback.format_exc())
        response.status = 500
        return {"error": str(e)}
    finally:
        if conn:
            try:
                conn.close()
            except Exception:
                pass

@app.route('/api/db/sync', method=['POST', 'OPTIONS'])
@enable_cors
def sync_full_state():
    conn = None
    try:
        data = request.json
        if not data:
            data = json.loads(request.body.read().decode('utf-8'))

        conn = get_db()
        cursor = conn.cursor()

        # Security Guard: Prevent accidental DB blanking if incoming payload is empty
        incoming_art_count = len(data.get('articulos', [])) if data and isinstance(data.get('articulos'), list) else 0
        db_execute(cursor, "SELECT COUNT(*) FROM Articulos")
        existing_art_row = cursor.fetchone()
        existing_art_count = existing_art_row[0] if existing_art_row else 0

        if existing_art_count > 0 and incoming_art_count == 0:
            response.status = 400
            return {"success": False, "message": "RECHAZADO POR SEGURIDAD: No se permite sincronizar un estado vacío sobre una base de datos con información activa."}

        # Clear existing tables in safe order
        db_execute(cursor, "DELETE FROM AuditoriaLogs;")
        db_execute(cursor, "DELETE FROM Salidas;")
        db_execute(cursor, "DELETE FROM Entradas;")
        db_execute(cursor, "DELETE FROM Clientes;")
        db_execute(cursor, "DELETE FROM MembresiaItems;")
        db_execute(cursor, "DELETE FROM Membresias;")
        db_execute(cursor, "DELETE FROM ArticuloProveedores;")
        db_execute(cursor, "DELETE FROM Articulos;")
        db_execute(cursor, "DELETE FROM Proveedores;")
        
        # Only clear/insert usuarios if provided
        if 'usuarios' in data and data['usuarios']:
            db_execute(cursor, "DELETE FROM Usuarios;")
            usr_rows = [(
                safe_str(u.get('id')),
                safe_str(u.get('nombre'), 150),
                safe_str(u.get('email'), 255),
                safe_str(u.get('password', '123456'), 255),
                safe_str(u.get('rol', 'Usuario'), 50),
                safe_str(u.get('fechaCreacion', ''), 50)
            ) for u in data.get('usuarios', []) if u.get('id')]
            usr_rows = deduplicate_rows_by_id(usr_rows)
            if usr_rows:
                db_executemany(cursor, "INSERT INTO Usuarios (id, nombre, email, password, rol, fecha_creacion) VALUES (?, ?, ?, ?, ?, ?)", usr_rows)

        # 1. Proveedores Bulk Insert
        prov_rows = [(
            safe_str(p.get('id')),
            safe_str(p.get('nombre'), 255),
            safe_str(p.get('telefono', ''), 100),
            safe_str(p.get('email', ''), 255)
        ) for p in data.get('proveedores', []) if p.get('id')]
        prov_rows = deduplicate_rows_by_id(prov_rows)
        if prov_rows:
            db_executemany(cursor, "INSERT INTO Proveedores (id, nombre, telefono, email) VALUES (?, ?, ?, ?)", prov_rows)

        valid_prov_ids = {p[0] for p in prov_rows}

        # 2. Articulos & ArticuloProveedores Bulk Insert
        art_rows = [(
            safe_str(a.get('id')),
            safe_str(a.get('bodega'), 255),
            safe_str(a.get('etiqueta'), 255),
            safe_str(a.get('cepa'), 255),
            safe_int(a.get('uxb'), 6),
            True if a.get('noReponer') else False
        ) for a in data.get('articulos', []) if a.get('id')]
        art_rows = deduplicate_rows_by_id(art_rows)
        if art_rows:
            db_executemany(cursor, "INSERT INTO Articulos (id, bodega, etiqueta, cepa, uxb, no_reponer) VALUES (?, ?, ?, ?, ?, ?)", art_rows)

        valid_art_ids = {a[0] for a in art_rows}

        art_prov_rows = []
        for a in data.get('articulos', []):
            art_id = safe_str(a.get('id'))
            if not art_id or art_id not in valid_art_ids:
                continue
            seen_pids = set()
            for pid in a.get('proveedoresIds', []):
                pid_str = safe_str(pid)
                if pid_str in valid_prov_ids and pid_str not in seen_pids:
                    seen_pids.add(pid_str)
                    art_prov_rows.append((art_id, pid_str))
        if art_prov_rows:
            db_executemany(cursor, "INSERT INTO ArticuloProveedores (articulo_id, proveedor_id) VALUES (?, ?)", art_prov_rows)

        # 3. Membresias & MembresiaItems Bulk Insert
        memb_rows = [(
            safe_str(m.get('id')),
            safe_str(m.get('codigo'), 50),
            safe_str(m.get('descripcion'), 255),
            safe_str(m.get('fechaDesde', ''), 20),
            safe_str(m.get('fechaHasta', ''), 20),
            safe_float(m.get('ganancia'), 40.0),
            safe_str(m.get('tipo', 'Selección'), 100),
            safe_float(m.get('precio'), 0.0)
        ) for m in data.get('membresias', []) if m.get('id')]
        memb_rows = deduplicate_rows_by_id(memb_rows)
        if memb_rows:
            db_executemany(cursor, "INSERT INTO Membresias (id, codigo, descripcion, fecha_desde, fecha_hasta, ganancia, tipo, precio) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", memb_rows)

        valid_memb_ids = {m[0] for m in memb_rows}

        memb_items_rows = []
        for m in data.get('membresias', []):
            m_id = safe_str(m.get('id'))
            if not m_id or m_id not in valid_memb_ids:
                continue
            items = m.get('items', [])
            if not items and m.get('articuloId'):
                items = [{"articuloId": m['articuloId'], "cantidad": m.get('cantidad', 1)}]
            seen_items = set()
            for item in items:
                art_id_str = safe_str(item.get('articuloId'))
                if art_id_str and art_id_str in valid_art_ids and art_id_str not in seen_items:
                    seen_items.add(art_id_str)
                    memb_items_rows.append((m_id, art_id_str, safe_int(item.get('cantidad'), 1)))
        if memb_items_rows:
            db_executemany(cursor, "INSERT INTO MembresiaItems (membresia_id, articulo_id, cantidad) VALUES (?, ?, ?)", memb_items_rows)

        # 4. Clientes Bulk Insert
        cli_rows = [(
            safe_str(c.get('id')),
            safe_str(c.get('nombre'), 150),
            safe_str(c.get('apellido'), 150),
            safe_str(c.get('telefono', ''), 100),
            safe_str(c.get('provincia', ''), 100),
            safe_str(c.get('localidad', ''), 100),
            safe_str(c.get('direccion', ''), 255),
            safe_str(c.get('membresiaId'), 100) if c.get('membresiaId') else None,
            safe_str(c.get('contacto', ''), 255),
            safe_str(c.get('fechaNacimiento', ''), 20)
        ) for c in data.get('clientes', []) if c.get('id')]
        cli_rows = deduplicate_rows_by_id(cli_rows)
        if cli_rows:
            db_executemany(cursor, "INSERT INTO Clientes (id, nombre, apellido, telefono, provincia, localidad, direccion, membresia_id, contacto, fecha_nacimiento) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", cli_rows)

        valid_cli_ids = {c[0] for c in cli_rows}

        # 5. Entradas Bulk Insert
        ent_rows = [(
            safe_str(e.get('id')),
            safe_int(e.get('numeroCompra'), 1),
            safe_str(e.get('articuloId')),
            safe_str(e.get('cepa', ''), 255),
            safe_str(e.get('proveedorId')),
            safe_int(e.get('cantidadCajas'), 1),
            safe_int(e.get('unidadesSumadas'), 0),
            safe_float(e.get('precioCaja') if e.get('precioCaja') is not None else e.get('precio'), 0.0),
            safe_float(e.get('costoAdicionalCaja') if e.get('costoAdicionalCaja') is not None else e.get('costoAdicional'), 0.0),
            safe_str(e.get('fecha', ''), 20),
            safe_float(e.get('precioVentaPublico'), 0.0),
            safe_float(e.get('precioVentaClub'), 0.0),
            safe_str(e.get('unidadEntrada', 'CAJA'), 50)
        ) for e in data.get('entradas', []) if e.get('id') and safe_str(e.get('articuloId')) in valid_art_ids and safe_str(e.get('proveedorId')) in valid_prov_ids]
        ent_rows = deduplicate_rows_by_id(ent_rows)
        if ent_rows:
            db_executemany(cursor, "INSERT INTO Entradas (id, numero_compra, articulo_id, cepa, proveedor_id, cantidad_cajas, unidades_sumadas, precio_caja, costo_adicional, fecha, precio_venta_publico, precio_venta_club, unidad_entrada) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", ent_rows)

        # 6. Salidas Bulk Insert
        sal_rows = [(
            safe_str(s.get('id')),
            safe_str(s.get('fecha', ''), 50),
            safe_str(s.get('clienteId')),
            safe_str(s.get('tipoVenta', 'Directa'), 50),
            safe_str(s.get('articuloId')),
            safe_str(s.get('membresiaId'), 100) if s.get('membresiaId') else None,
            safe_int(s.get('cantidadBotellas'), 1),
            safe_str(s.get('detalle', ''), 255),
            safe_float(s.get('precioUnitario'), 0.0),
            safe_float(s.get('precioVentaPublico'), 0.0),
            safe_float(s.get('precioVentaClub'), 0.0),
            safe_float(s.get('costoTotalFifo'), 0.0),
            safe_float(s.get('gananciaNominal'), 0.0),
            safe_str(json.dumps(s.get('lotesDetalle')) if isinstance(s.get('lotesDetalle'), (list, dict)) else s.get('lotesDetalle', '')),
            bool(s.get('pagado', True)) if s.get('pagado') is not None else True,
            bool(s.get('entregado', True)) if s.get('entregado') is not None else True
        ) for s in data.get('salidas', []) if s.get('id')]
        sal_rows = deduplicate_rows_by_id(sal_rows)
        if sal_rows:
            db_executemany(cursor, "INSERT INTO Salidas (id, fecha, cliente_id, tipo_venta, articulo_id, membresia_id, cantidad_botellas, detalle, precio_unitario, precio_venta_publico, precio_venta_club, costo_total_fifo, ganancia_nominal, lotes_detalle, pagado, entregado) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", sal_rows)

        # 7. AuditoriaLogs Bulk Insert
        audit_rows = [(
            safe_str(log.get('id')),
            safe_str(log.get('fechaHora', ''), 50),
            safe_str(log.get('usuario', ''), 255),
            safe_str(log.get('modulo', ''), 100),
            safe_str(log.get('accion', ''), 100),
            safe_str(log.get('detalle', ''))
        ) for log in data.get('auditoriaLogs', []) if log.get('id')]
        audit_rows = deduplicate_rows_by_id(audit_rows)
        if audit_rows:
            db_executemany(cursor, "INSERT INTO AuditoriaLogs (id, fecha_hora, usuario, modulo, accion, detalle) VALUES (?, ?, ?, ?, ?, ?)", audit_rows)

        conn.commit()
        conn.close()

        db_name_str = "Supabase / PostgreSQL" if IS_POSTGRES else "SQL Server 2019"
        return {"success": True, "message": f"Datos sincronizados masivamente a alta velocidad en {db_name_str}"}

    except Exception as e:
        err_trace = traceback.format_exc().encode('ascii', 'backslashreplace').decode('ascii')
        print("ERROR DURANTE SYNC BULK DB:", err_trace)
        if conn:
            try:
                conn.rollback()
                conn.close()
            except Exception:
                pass
        response.status = 500
        return {
            "success": False,
            "error": f"Fallo de Transacción en la Base de Datos: {str(e)}",
            "message": f"Fallo de Transacción en la Base de Datos: {str(e)}"
        }

def markdown_to_clean_html(text):
    import re
    if not text:
        return ''
    s = text.strip()
    # Strip markdown code fences if model wrapped HTML in ```html ... ```
    s = re.sub(r'^```(?:html)?\s*', '', s, flags=re.IGNORECASE)
    s = re.sub(r'\s*```$', '', s)
    # If response already contains block HTML tags, just clean markdown bold/newlines lightly
    if '<table' in s or '<ul' in s or '<div' in s:
        s = re.sub(r'\*\*(.+?)\*\*', r'<strong>\1</strong>', s)
        return s
    # Convert markdown headings, bold, italic, lists, newlines
    lines = s.split('\n')
    out = []
    in_ul = False
    for line in lines:
        stripped = line.strip()
        if stripped.startswith('- ') or stripped.startswith('* '):
            if not in_ul:
                out.append('<ul style="padding-left:1.2rem; margin:0.4rem 0;">')
                in_ul = True
            item = stripped[2:]
            item = re.sub(r'\*\*(.+?)\*\*', r'<strong>\1</strong>', item)
            item = re.sub(r'\*(.+?)\*', r'<em>\1</em>', item)
            out.append(f'<li>{item}</li>')
        else:
            if in_ul:
                out.append('</ul>')
                in_ul = False
            if stripped.startswith('### '):
                h = re.sub(r'\*\*(.+?)\*\*', r'<strong>\1</strong>', stripped[4:])
                out.append(f'<div style="font-weight:700; color:var(--gold-accent); margin-top:0.5rem;">{h}</div>')
            elif stripped.startswith('## '):
                h = re.sub(r'\*\*(.+?)\*\*', r'<strong>\1</strong>', stripped[3:])
                out.append(f'<div style="font-weight:700; color:var(--gold-accent); font-size:0.95rem; margin-top:0.5rem;">{h}</div>')
            elif stripped == '':
                out.append('<br>')
            else:
                p = re.sub(r'\*\*(.+?)\*\*', r'<strong>\1</strong>', stripped)
                p = re.sub(r'\*(.+?)\*', r'<em>\1</em>', p)
                out.append(f'{p}<br>')
    if in_ul:
        out.append('</ul>')
    return ''.join(out)

@app.route('/api/ai/chat', method=['POST', 'OPTIONS'])
@enable_cors
def ai_chat():
    try:
        data = request.json or json.loads(request.body.read().decode('utf-8'))
        prompt = (data.get('prompt') or '').strip()
        api_key = (data.get('apiKey') or os.environ.get('GEMINI_API_KEY') or '').strip()
        state_data = data.get('state') or {}
        context_summary = (data.get('contextSummary') or '').strip()
        history = data.get('history') or []

        if not prompt:
            response.status = 400
            return {"success": False, "message": "Debe proporcionar una pregunta o prompt."}

        if not api_key:
            response.status = 400
            return {
                "success": False,
                "code": "NO_API_KEY",
                "message": "Se requiere una clave de API de Google Gemini (Gratuita en AI Studio) para consultar a la Inteligencia Artificial Real."
            }

        today_str = datetime.datetime.now().strftime("%Y-%m-%d")

        if not context_summary and state_data:
            art_map = {str(a.get('id')): a for a in state_data.get('articulos', [])}
            cli_map = {str(c.get('id')): c for c in state_data.get('clientes', [])}
            prov_map = {str(p.get('id')): p for p in state_data.get('proveedores', [])}

            art_lines = [
                f"- {a.get('bodega')} {a.get('etiqueta')} ({a.get('cepa')}, UxB:{a.get('uxb')}, NoReponer:{bool(a.get('noReponer'))})"
                for a in state_data.get('articulos', [])
            ]
            cli_lines = [
                f"- {c.get('nombre')} {c.get('apellido')} | Memb:{c.get('membresiaId') or 'Sin'} | Loc:{c.get('localidad')}, {c.get('provincia')} | Nac:{c.get('fechaNacimiento') or '-'}"
                for c in state_data.get('clientes', [])
            ]
            sal_lines = []
            for s in state_data.get('salidas', [])[-150:]:
                c = cli_map.get(str(s.get('clienteId')), {})
                a = art_map.get(str(s.get('articuloId')), {})
                c_name = f"{c.get('nombre', '')} {c.get('apellido', '')}".strip() or str(s.get('clienteId'))
                a_name = f"{a.get('bodega', '')} {a.get('etiqueta', '')}".strip() or str(s.get('articuloId'))
                sal_lines.append(
                    f"- {s.get('fecha')} | {c_name} | {s.get('tipoVenta')} | {a_name} | {s.get('cantidadBotellas')} bot | PU:${s.get('precioUnitario')} | GanPEPS:${s.get('gananciaNominal')} | Pagado:{s.get('pagado')} | Entregado:{s.get('entregado')}"
                )
            ent_lines = []
            for e in state_data.get('entradas', [])[-80:]:
                a = art_map.get(str(e.get('articuloId')), {})
                p = prov_map.get(str(e.get('proveedorId')), {})
                a_name = f"{a.get('bodega', '')} {a.get('etiqueta', '')}".strip() or str(e.get('articuloId'))
                ent_lines.append(
                    f"- Compra #{e.get('numeroCompra')} ({e.get('fecha')}) | {a_name} | Prov:{p.get('nombre', '-')} | +{e.get('unidadesSumadas')} bot | Precio:{e.get('precioCaja')} ({e.get('unidadEntrada','CAJA')}) | Adic:{e.get('costoAdicionalCaja',0)}"
                )
            context_summary = (
                f"ARTÍCULOS ({len(art_lines)}):\n" + "\n".join(art_lines) + "\n\n" +
                f"CLIENTES ({len(cli_lines)}):\n" + "\n".join(cli_lines) + "\n\n" +
                f"ÚLTIMAS COMPRAS/ENTRADAS ({len(ent_lines)}):\n" + "\n".join(ent_lines) + "\n\n" +
                f"ÚLTIMAS VENTAS/SALIDAS ({len(sal_lines)}):\n" + "\n".join(sal_lines)
            )

        system_instruction = (
            f"Eres CavaBot, el analista de negocios e Inteligencia Artificial de BORRA - Vinos de Selección (CavaControl). Fecha actual: {today_str}.\n"
            "Debes razonar, cruzar datos, detectar oportunidades comerciales, analizar márgenes, stock, reposición, clientes, estacionalidad y responder con precisión absoluta usando exclusivamente los datos reales provistos.\n\n"
            "REGLAS:\n"
            "1. Responde en español argentino, claro, directo, analítico y accionable.\n"
            "2. No inventes datos ni cifras. Si un dato no figura en el contexto, aclaralo.\n"
            "3. Cuando hagas cálculos (sumas, márgenes, promedios, comparativas entre meses/quincenas/clientes/cepas), verifica los números con exactitud.\n"
            "4. Formatea los importes en Pesos Argentinos ($) con separador de miles (ej: $125.400).\n"
            "5. Usa formato limpio con negritas (**texto**), viñetas cortas o tablas HTML compactas (<table class='cavabot-table'>) cuando convenga.\n"
            "6. Sé conciso pero profundo: primero el dato/respuesta concreta, luego un insight útil si aporta valor.\n\n"
            f"=== DATOS EN VIVO DEL NEGOCIO ===\n{context_summary}"
        )

        import urllib.request
        import urllib.error

        contents = []
        if isinstance(history, list):
            for h in history[-8:]:
                role = 'model' if h.get('role') == 'model' else 'user'
                txt = str(h.get('text') or '').strip()
                if txt:
                    contents.append({"role": role, "parts": [{"text": txt}]})
        contents.append({"role": "user", "parts": [{"text": prompt}]})

        payload = {
            "system_instruction": {"parts": [{"text": system_instruction}]},
            "contents": contents,
            "generationConfig": {
                "temperature": 0.25,
                "maxOutputTokens": 2048
            }
        }

        def is_invalid_key_error(status_code, msg_text):
            low = (msg_text or "").lower()
            if status_code in (401, 403):
                return True
            return ("api key not valid" in low) or ("api_key_invalid" in low) or ("invalid api key" in low)

        def call_gemini_model(model_name):
            gemini_url = f"https://generativelanguage.googleapis.com/v1beta/models/{model_name}:generateContent?key={api_key}"
            req = urllib.request.Request(
                gemini_url,
                data=json.dumps(payload).encode('utf-8'),
                headers={'Content-Type': 'application/json'},
                method='POST'
            )
            with urllib.request.urlopen(req, timeout=45) as resp:
                res_body = json.loads(resp.read().decode('utf-8'))
                candidates = res_body.get('candidates', [])
                if candidates:
                    parts = candidates[0].get('content', {}).get('parts', [])
                    text_parts = [p.get('text', '') for p in parts if isinstance(p, dict) and p.get('text') and not p.get('thought')]
                    reply = "\n".join(text_parts).strip()
                    if reply:
                        return {
                            "success": True,
                            "model": model_name,
                            "rawText": reply,
                            "reply": markdown_to_clean_html(reply)
                        }
            return None

        def discover_gemini_models():
            try:
                list_url = f"https://generativelanguage.googleapis.com/v1beta/models?key={api_key}"
                req = urllib.request.Request(list_url, method='GET')
                with urllib.request.urlopen(req, timeout=15) as resp:
                    body = json.loads(resp.read().decode('utf-8'))
                excluded = ("embedding", "imagen", "veo", "tts", "audio", "robotics", "computer-use", "aqa", "bison", "gecko")
                candidates = []
                for m in body.get('models', []):
                    methods = m.get('supportedGenerationMethods', [])
                    raw_name = (m.get('name') or '').replace('models/', '').strip()
                    low = raw_name.lower()
                    if 'generateContent' in methods and 'gemini' in low and not any(ex in low for ex in excluded):
                        candidates.append(raw_name)

                def score_model(name):
                    low = name.lower()
                    score = 0
                    if 'flash' in low:
                        score += 100
                    if '3.5' in low:
                        score += 50
                    elif '3.' in low or 'gemini-3' in low:
                        score += 40
                    elif '2.5' in low:
                        score += 30
                    if 'lite' in low:
                        score -= 5
                    if 'preview' in low or 'exp' in low:
                        score -= 2
                    return score

                candidates.sort(key=score_model, reverse=True)
                return candidates
            except Exception:
                return []

        models_to_try = [
            "gemini-3.5-flash",
            "gemini-3.5-flash-lite",
            "gemini-3-flash-preview",
            "gemini-2.5-flash",
            "gemini-2.5-flash-lite"
        ]
        tried = set()
        last_error = "No se pudo conectar con Gemini."
        auth_failed = False

        for model_name in models_to_try:
            tried.add(model_name)
            try:
                ok_res = call_gemini_model(model_name)
                if ok_res:
                    return ok_res
                last_error = f"Respuesta vacía del modelo {model_name}."
            except urllib.error.HTTPError as he:
                err_text = he.read().decode('utf-8', errors='ignore')
                last_error = f"HTTP {he.code} ({model_name}): {err_text[:280]}"
                if is_invalid_key_error(he.code, err_text):
                    auth_failed = True
                    break
            except Exception as ex:
                last_error = f"Error con {model_name}: {str(ex)}"

        if not auth_failed:
            discovered = discover_gemini_models()
            for model_name in discovered:
                if model_name in tried:
                    continue
                tried.add(model_name)
                try:
                    ok_res = call_gemini_model(model_name)
                    if ok_res:
                        return ok_res
                except urllib.error.HTTPError as he:
                    err_text = he.read().decode('utf-8', errors='ignore')
                    last_error = f"HTTP {he.code} ({model_name}): {err_text[:280]}"
                    if is_invalid_key_error(he.code, err_text):
                        break
                except Exception as ex:
                    last_error = f"Error con {model_name}: {str(ex)}"
                if len(tried) >= 8:
                    break

        return {"success": False, "error": last_error}

    except Exception as e:
        err_trace = traceback.format_exc().encode('ascii', 'backslashreplace').decode('ascii')
        print("ERROR AI CHAT:", err_trace)
        response.status = 500
        return {"success": False, "error": f"Error procesando consulta de IA: {str(e)}"}

@app.route('/<filename:path>', method=['GET', 'OPTIONS'])
@enable_cors
def serve_static(filename):
    res = static_file(filename, root='.')
    res.headers['Cache-Control'] = 'no-cache, no-store, must-revalidate'
    res.headers['Pragma'] = 'no-cache'
    res.headers['Expires'] = '0'
    return res

@app.route('/', method=['GET', 'OPTIONS'])
@enable_cors
def serve_index():
    res = static_file('index.html', root='.')
    res.headers['Cache-Control'] = 'no-cache, no-store, must-revalidate'
    res.headers['Pragma'] = 'no-cache'
    res.headers['Expires'] = '0'
    return res

if __name__ == '__main__':
    print(f"Iniciando servidor de conexión CavaControl en http://{HOST}:{PORT} ...")
    run(app, host=HOST, port=PORT, quiet=False)
