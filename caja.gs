/**
 * ============================================================================
 * SISTEMA DE CAJA - SISTEMA SOL & VERDE
 * ============================================================================
 * Arqueo de efectivo, proveedores, gastos e ingresos
 * ============================================================================
 */

const CajaRepository = {
  /**
   * Obtiene la hoja de CAJA_ARQUEOS
   * @returns {GoogleAppsScript.Spreadsheet.Sheet}
   */
  getHoja: function() {
    const ss = getSpreadsheet();
    let hoja = ss.getSheetByName(CONFIG.HOJAS.CAJA_ARQUEOS);

    // Crear hoja si no existe
    if (!hoja) {
      hoja = ss.insertSheet(CONFIG.HOJAS.CAJA_ARQUEOS);
      hoja.appendRow(['ID', 'FECHA', 'SESION_ID', 'TIPO', 'DESCRIPCION', 'MONTO', 'USUARIO', 'TIMESTAMP', 'DETALLE_JSON']);
      hoja.getRange(1, 1, 1, 9).setFontWeight('bold').setBackground('#FF6F00').setFontColor('#FFFFFF');
      hoja.setFrozenRows(1);
    } else {
      // Migración: agrega la 9na columna a hojas creadas antes de este cambio.
      var lastColMig = hoja.getLastColumn();
      if (lastColMig < 9) {
        hoja.getRange(1, 9).setValue('DETALLE_JSON');
        hoja.getRange(1, 9).setFontWeight('bold').setBackground('#FF6F00').setFontColor('#FFFFFF');
      }
    }

    return hoja;
  },

  /**
   * Parsea de forma segura el JSON de items guardado en DETALLE_JSON.
   * Devuelve [] si está vacío, corrupto, o no es un array.
   */
  _parsearDetalleItems: function(raw) {
    if (!raw) return [];
    try {
      var parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      return [];
    }
  },

  /**
   * Genera un nuevo ID autoincremental
   * @returns {number} Nuevo ID
   */
  generarNuevoID: function() {
    const hoja = this.getHoja();
    const lastRow = hoja.getLastRow();
    if (lastRow <= 1) return 1;

    const ids = hoja.getRange(2, 1, lastRow - 1, 1).getValues();
    let maxId = 0;
    for (const [id] of ids) {
      if (typeof id === 'number' && id > maxId) maxId = id;
    }
    return maxId + 1;
  },

  /**
   * Guarda una sesion completa de arqueo
   * @param {Object} datos - Datos del arqueo
   * @returns {Object} Resultado
   */
  guardarSesion: function(datos) {
    const lock = LockService.getScriptLock();

    try {
      lock.waitLock(30000);

      const hoja = this.getHoja();
      const sesionId = generarSesionId();
      const fecha = datos.fecha ? parsearFechaLocal(datos.fecha) : new Date();
      const timestamp = new Date();
      const usuario = Session.getActiveUser().getEmail();

      const registros = [];
      const idBase = this.generarNuevoID(); // ← UNA sola llamada antes del loop
      let idActual = idBase;                // ← contador local que se incrementa

      // 1. Guardar denominaciones de efectivo (billetes y monedas)
      if (datos.arqueo) {
        for (const [key, value] of Object.entries(datos.arqueo)) {
          if (typeof value === 'object' && value !== null) {
            const contador = key;
            for (const [tipo, cantidad] of Object.entries(value)) {
              if (cantidad > 0) {
                const denom = [...DENOMINACIONES.BILLETES, ...DENOMINACIONES.MONEDAS].find(d => d.tipo === tipo);
                if (denom) {
                  const monto = cantidad * denom.valor;
                  registros.push([
                    idActual++,
                    fecha,
                    sesionId,
                    tipo + '::' + contador,
                    `${contador}: ${cantidad} x ${denom.nombre}`,
                    monto,
                    usuario,
                    timestamp,
                    ''
                  ]);
                }
              }
            }
          } else if (typeof value === 'number' && value > 0) {
            const tipo = key;
            const cantidad = value;
            const denom = [...DENOMINACIONES.BILLETES, ...DENOMINACIONES.MONEDAS].find(d => d.tipo === tipo);
            if (denom) {
              const monto = cantidad * denom.valor;
              registros.push([
                idActual++,
                fecha,
                sesionId,
                tipo,
                `${cantidad} x ${denom.nombre}`,
                monto,
                usuario,
                timestamp,
                ''
              ]);
            }
          }
        }
      }

      // 2. Guardar proveedores
      if (datos.proveedores && Array.isArray(datos.proveedores)) {
        for (const prov of datos.proveedores) {
          if (prov.monto > 0) {
            // Serializar el detalle de items del remito para poder mostrarlo
            // luego en el historial de caja.
            var detalleItemsProv = '';
            if (Array.isArray(prov.items) && prov.items.length > 0) {
              try { detalleItemsProv = JSON.stringify(prov.items); } catch (eJson) { detalleItemsProv = ''; }
            }
            registros.push([
              idActual++,              // ← usar y luego incrementar
              fecha,
              sesionId,
              CONFIG.TIPOS_CAJA.PROVEEDOR,
              prov.descripcion || 'Pago proveedor',
              -prov.monto, // Negativo porque es salida
              usuario,
              timestamp,
              detalleItemsProv
            ]);
          }
        }
      }

      // 3. Guardar gastos extras
      if (datos.gastos && Array.isArray(datos.gastos)) {
        for (const gasto of datos.gastos) {
          if (gasto.monto > 0) {
            registros.push([
              idActual++,              // ← usar y luego incrementar
              fecha,
              sesionId,
              CONFIG.TIPOS_CAJA.GASTO_EXTRA,
              gasto.descripcion || 'Gasto extra',
              -gasto.monto, // Negativo porque es salida
              usuario,
              timestamp,
              ''
            ]);
          }
        }
      }

      // 4. Guardar ingresos adicionales
      if (datos.ingresos && Array.isArray(datos.ingresos)) {
        for (const ingreso of datos.ingresos) {
          if (ingreso.monto > 0) {
            registros.push([
              idActual++,              // ← usar y luego incrementar
              fecha,
              sesionId,
              CONFIG.TIPOS_CAJA.INGRESO,
              ingreso.descripcion || 'Ingreso adicional',
              ingreso.monto,
              usuario,
              timestamp,
              ''
            ]);
          }
        }
      }

      // 5. Guardar resumen de cobranzas del dia
      if (datos.totalCobranzas > 0) {
        registros.push([
          idActual++,
          fecha,
          sesionId,
          CONFIG.TIPOS_CAJA.COBRANZA,
          'Total cobranzas del dia',
          datos.totalCobranzas,
          usuario,
          timestamp,
          ''
        ]);
      }

      // 6. Guardar total de fiados del dia
      if (datos.totalFiados > 0) {
        registros.push([
          idActual++,
          fecha,
          sesionId,
          CONFIG.TIPOS_CAJA.FIADO_DIA,
          'Total fiados del dia',
          datos.totalFiados,
          usuario,
          timestamp,
          ''
        ]);
      }

      // 7. Neto declarado por el usuario. Es el que vale en el historial; la
      //    descripción guarda el del sistema y la diferencia, para auditar
      if (typeof datos.netoDeclarado === 'number' && isFinite(datos.netoDeclarado)) {
        const netoSist = Number(datos.netoSistema);
        const dif = isFinite(netoSist) ? datos.netoDeclarado - netoSist : 0;
        registros.push([
          idActual++,
          fecha,
          sesionId,
          'NETO_DECLARADO',
          isFinite(netoSist)
            ? 'Neto declarado (sistema ' + Math.round(netoSist) + ', diferencia ' + Math.round(dif) + ')'
            : 'Neto declarado',
          datos.netoDeclarado,
          usuario,
          timestamp,
          JSON.stringify({ netoSistema: isFinite(netoSist) ? netoSist : null, diferencia: dif })
        ]);
      }

      // Insertar todos los registros en un solo setValues (evita N appendRow)
      if (registros.length > 0) {
        conRetry(() => {
          const startRow = hoja.getLastRow() + 1;
          hoja.getRange(startRow, 1, registros.length, registros[0].length).setValues(registros);
        }, { contexto: 'CAJA.guardarSesion.setValues', maxIntentos: 3 });
      }

      lock.releaseLock();

      // Calcular totales
      const totales = this.calcularTotalesSesion(registros);

      // M-06: Auditoría de arqueo de caja
      AuditLogger.registrar({
        modulo:      'CAJA',
        operacion:   'GUARDAR_ARQUEO',
        entidadId:   sesionId,
        entidadDesc: 'Arqueo fecha: ' + Utilities.formatDate(fecha, Session.getScriptTimeZone(), 'dd/MM/yyyy'),
        antes:       null,
        despues:     { registros: registros.length, totalEfectivo: totales.efectivo || 0 },
        montoImpacto: totales.efectivo || 0
      });

      return {
        success: true,
        sesionId: sesionId,
        fecha: formatearFechaLocal(fecha),
        registros: registros.length,
        totales: totales
      };

    } catch (error) {
      lock.releaseLock();
      throw error;
    }
  },

  /**
   * Calcula totales de una sesion
   * @param {Array} registros - Registros de la sesion
   * @returns {Object} Totales
   */
  calcularTotalesSesion: function(registros) {
    let totalEfectivo = 0;
    let totalProveedores = 0;
    let totalGastos = 0;
    let totalIngresos = 0;
    let totalCobranzas = 0;
    let totalFiados = 0;
    let netoDeclarado = null;

    for (const reg of registros) {
      const tipo = String(reg[3] || '');
      const monto = reg[5];
      const tipoBase = tipo.split('::')[0];

      if (tipoBase.startsWith('BILLETE_') || tipoBase.startsWith('MONEDA_')) {
        totalEfectivo += monto;
      } else if (tipo === CONFIG.TIPOS_CAJA.PROVEEDOR) {
        totalProveedores += Math.abs(monto);
      } else if (tipo === CONFIG.TIPOS_CAJA.GASTO_EXTRA) {
        totalGastos += Math.abs(monto);
      } else if (tipo === CONFIG.TIPOS_CAJA.INGRESO) {
        totalIngresos += monto;
      } else if (tipo === CONFIG.TIPOS_CAJA.COBRANZA) {
        totalCobranzas += monto;
      } else if (tipo === CONFIG.TIPOS_CAJA.FIADO_DIA) {
        totalFiados += monto;
      } else if (tipo === 'NETO_DECLARADO') {
        netoDeclarado = Number(monto);
      }
    }

    const netoSistema = totalEfectivo - totalProveedores - totalGastos + totalIngresos;
    return {
      efectivo: totalEfectivo,
      proveedores: totalProveedores,
      gastos: totalGastos,
      ingresos: totalIngresos,
      cobranzas: totalCobranzas,
      fiados: totalFiados,
      netoSistema: netoSistema,
      netoDeclarado: netoDeclarado,
      diferencia: netoDeclarado === null ? 0 : netoDeclarado - netoSistema,
      // El neto que vale es el que declaró el usuario, si lo hay
      neto: netoDeclarado === null ? netoSistema : netoDeclarado
    };
  },

  /**
   * Obtiene el historial de sesiones de caja
   * @param {number} limite - Cantidad maxima de sesiones
   * @returns {Array<Object>} Array de sesiones
   */
  obtenerHistorial: function(limite = 30) {
    const hoja = this.getHoja();
    const datos = hoja.getDataRange().getValues();

    if (datos.length <= 1) return [];

    // Agrupar por sesion_id
    const sesiones = new Map();

    for (let i = 1; i < datos.length; i++) {
      const fila = datos[i];
      const sesionId = fila[CONFIG.COLS_CAJA.SESION_ID];

      if (!sesiones.has(sesionId)) {
        sesiones.set(sesionId, {
          sesionId: sesionId,
          fecha: fila[CONFIG.COLS_CAJA.FECHA] instanceof Date ? formatearFechaLocal(fila[CONFIG.COLS_CAJA.FECHA]) : fila[CONFIG.COLS_CAJA.FECHA],
          usuario: fila[CONFIG.COLS_CAJA.USUARIO],
          registros: []
        });
      }

      sesiones.get(sesionId).registros.push({
        id: fila[CONFIG.COLS_CAJA.ID],
        tipo: fila[CONFIG.COLS_CAJA.TIPO],
        descripcion: fila[CONFIG.COLS_CAJA.DESCRIPCION],
        monto: fila[CONFIG.COLS_CAJA.MONTO],
        items: this._parsearDetalleItems(fila[CONFIG.COLS_CAJA.DETALLE_JSON])
      });
    }

    // Convertir a array y ordenar por fecha descendente
    const resultado = Array.from(sesiones.values());
    resultado.sort((a, b) => parsearFechaLocal(b.fecha) - parsearFechaLocal(a.fecha));

    // Calcular totales para cada sesion
    for (const sesion of resultado) {
      sesion.totales = {
        efectivo: 0,
        proveedores: 0,
        gastos: 0,
        ingresos: 0
      };

      let netoDeclarado = null;
      for (const reg of sesion.registros) {
        const tipoBase = String(reg.tipo || '').split('::')[0];
        if (tipoBase.startsWith('BILLETE_') || tipoBase.startsWith('MONEDA_')) {
          sesion.totales.efectivo += reg.monto;
        } else if (reg.tipo === CONFIG.TIPOS_CAJA.PROVEEDOR) {
          sesion.totales.proveedores += Math.abs(reg.monto);
        } else if (reg.tipo === CONFIG.TIPOS_CAJA.GASTO_EXTRA) {
          sesion.totales.gastos += Math.abs(reg.monto);
        } else if (reg.tipo === CONFIG.TIPOS_CAJA.INGRESO) {
          sesion.totales.ingresos += reg.monto;
        } else if (reg.tipo === 'NETO_DECLARADO') {
          netoDeclarado = Number(reg.monto);
        }
      }

      const netoSistema = sesion.totales.efectivo - sesion.totales.proveedores - sesion.totales.gastos + sesion.totales.ingresos;
      sesion.totales.netoSistema = netoSistema;
      sesion.totales.netoDeclarado = netoDeclarado;
      sesion.totales.diferencia = netoDeclarado === null ? 0 : netoDeclarado - netoSistema;
      // En el historial aparece el neto que declaró el usuario
      sesion.totales.neto = netoDeclarado === null ? netoSistema : netoDeclarado;
    }

    return resultado.slice(0, limite);
  },

  /**
   * Obtiene detalle de una sesion especifica
   * @param {string} sesionId - ID de la sesion
   * @returns {Object} Detalle de la sesion
   */
  obtenerSesion: function(sesionId) {
    const hoja = this.getHoja();
    const datos = hoja.getDataRange().getValues();

    const registros = [];
    let fecha = null;
    let usuario = null;

    for (let i = 1; i < datos.length; i++) {
      const fila = datos[i];
      if (fila[CONFIG.COLS_CAJA.SESION_ID] === sesionId) {
        if (!fecha) {
          fecha = fila[CONFIG.COLS_CAJA.FECHA];
          usuario = fila[CONFIG.COLS_CAJA.USUARIO];
        }

        registros.push({
          id: fila[CONFIG.COLS_CAJA.ID],
          tipo: fila[CONFIG.COLS_CAJA.TIPO],
          descripcion: fila[CONFIG.COLS_CAJA.DESCRIPCION],
          monto: fila[CONFIG.COLS_CAJA.MONTO],
          items: this._parsearDetalleItems(fila[CONFIG.COLS_CAJA.DETALLE_JSON])
        });
      }
    }

    if (registros.length === 0) return null;

    return {
      sesionId: sesionId,
      fecha: fecha instanceof Date ? formatearFechaLocal(fecha) : fecha,
      usuario: usuario,
      registros: registros
    };
  }
};

/**
 * Genera el resumen de arqueo para impresion
 * @param {string} sesionId - ID de la sesion (opcional, ultima si no se especifica)
 * @returns {Object} Datos del arqueo para imprimir
 */
function generarResumenArqueo(sesionId) {
  let sesion;

  if (sesionId) {
    sesion = CajaRepository.obtenerSesion(sesionId);
  } else {
    const historial = CajaRepository.obtenerHistorial(1);
    sesion = historial.length > 0 ? CajaRepository.obtenerSesion(historial[0].sesionId) : null;
  }

  if (!sesion) {
    return { error: 'No se encontro la sesion de caja' };
  }

  // Organizar datos por tipo
  const efectivo = {
    billetes: [],
    monedas: [],
    total: 0
  };
  const proveedores = [];
  const gastos = [];
  const ingresos = [];

  for (const reg of sesion.registros) {
    const tipoBase = String(reg.tipo || '').split('::')[0];
    if (tipoBase.startsWith('BILLETE_')) {
      const denom = DENOMINACIONES.BILLETES.find(d => d.tipo === tipoBase);
      efectivo.billetes.push({
        denominacion: denom ? denom.nombre : tipoBase,
        descripcion: reg.descripcion,
        monto: reg.monto
      });
      efectivo.total += reg.monto;
    } else if (tipoBase.startsWith('MONEDA_')) {
      const denom = DENOMINACIONES.MONEDAS.find(d => d.tipo === tipoBase);
      efectivo.monedas.push({
        denominacion: denom ? denom.nombre : tipoBase,
        descripcion: reg.descripcion,
        monto: reg.monto
      });
      efectivo.total += reg.monto;
    } else if (reg.tipo === CONFIG.TIPOS_CAJA.PROVEEDOR) {
      proveedores.push({
        descripcion: reg.descripcion,
        monto: Math.abs(reg.monto)
      });
    } else if (reg.tipo === CONFIG.TIPOS_CAJA.GASTO_EXTRA) {
      gastos.push({
        descripcion: reg.descripcion,
        monto: Math.abs(reg.monto)
      });
    } else if (reg.tipo === CONFIG.TIPOS_CAJA.INGRESO) {
      ingresos.push({
        descripcion: reg.descripcion,
        monto: reg.monto
      });
    }
  }

  const regDeclarado = sesion.registros.filter(r => r.tipo === 'NETO_DECLARADO')[0];
  const netoDeclaradoResumen = regDeclarado ? Number(regDeclarado.monto) : null;
  const totalProveedores = proveedores.reduce((sum, p) => sum + p.monto, 0);
  const totalGastos = gastos.reduce((sum, g) => sum + g.monto, 0);
  const totalIngresos = ingresos.reduce((sum, i) => sum + i.monto, 0);

  return {
    sesionId: sesion.sesionId,
    fecha: sesion.fecha,
    fechaFormateada: formatearFecha(parsearFechaLocal(sesion.fecha)),
    usuario: sesion.usuario,
    efectivo: efectivo,
    proveedores: proveedores,
    gastos: gastos,
    ingresos: ingresos,
    totales: {
      efectivo: efectivo.total,
      proveedores: totalProveedores,
      gastos: totalGastos,
      ingresos: totalIngresos,
      netoSistema: efectivo.total - totalProveedores - totalGastos + totalIngresos,
      netoDeclarado: netoDeclaradoResumen,
      neto: netoDeclaradoResumen === null ? efectivo.total - totalProveedores - totalGastos + totalIngresos : netoDeclaradoResumen
    }
  };
}

// ============================================================================
// FASE 2: BORRADORES EN LA NUBE POR USUARIO
// ============================================================================

/**
 * Guarda un borrador del estado de caja para un usuario específico.
 * @param {string} usuarioId
 * @param {string} datosJSON
 * @returns {{ success: boolean }}
 */
function guardarBorradorCaja(usuarioId, datosJSON) {
  try {
    // ScriptProperties tiene límite de ~9KB por propiedad
    if (datosJSON && datosJSON.length > 8500) {
      Logger.log('[CAJA] Borrador de ' + usuarioId + ' supera 8.5KB (' + datosJSON.length + ' chars). Truncando campos no esenciales.');
      // Intentar comprimir: parsear y eliminar denominaciones cero
      try {
        const obj = JSON.parse(datosJSON);
        if (obj.arqueo) {
          // Eliminar denominaciones con cantidad 0
          Object.keys(obj.arqueo).forEach(k => {
            if (!obj.arqueo[k] || obj.arqueo[k] === 0) delete obj.arqueo[k];
          });
        }
        const comprimido = JSON.stringify(obj);
        if (comprimido.length <= 8500) {
          PropertiesService.getScriptProperties()
            .setProperty('borrador_caja_' + usuarioId, comprimido);
          return { success: true, advertencia: 'Borrador guardado en modo comprimido.' };
        }
      } catch (parseErr) {
        // Si no se puede parsear, continuar con el original
      }
      return {
        success: false,
        error: 'El borrador es demasiado grande para guardarse en la nube (' + datosJSON.length + ' caracteres). Guardá el arqueo manualmente.'
      };
    }
    PropertiesService.getScriptProperties()
      .setProperty('borrador_caja_' + usuarioId, datosJSON);
    return { success: true };
  } catch (e) {
    Logger.log('[CAJA] Error al guardar borrador para ' + usuarioId + ': ' + e.message);
    return { success: false, error: e.message };
  }
}

/**
 * Obtiene el borrador guardado del estado de caja para un usuario.
 * @param {string} usuarioId
 * @returns {{ success: boolean, datos: string|null }}
 */
function obtenerBorradorCaja(usuarioId) {
  try {
    const datos = PropertiesService.getScriptProperties()
      .getProperty('borrador_caja_' + usuarioId);
    return { success: true, datos: datos || null };
  } catch (e) {
    return { success: false, datos: null };
  }
}

/**
 * Elimina el borrador guardado del estado de caja para un usuario.
 * @param {string} usuarioId
 * @returns {{ success: boolean }}
 */
function eliminarBorradorCaja(usuarioId) {
  try {
    PropertiesService.getScriptProperties()
      .deleteProperty('borrador_caja_' + usuarioId);
    return { success: true };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

// ============================================================================
// BORRADOR DEL ARQUEO, CON VERSIÓN Y POR PARTES
//
// Reemplaza al borrador de una sola propiedad (máx. ~8,5 KB, sin versión): un
// remito largo hacía fallar el guardado en silencio, y una versión vieja que
// llegaba tarde pisaba a una nueva. Ahora:
//   - se guarda en partes de 8.000 caracteres (hasta ~240 KB);
//   - cada borrador trae la hora del cambio (ts) y el servidor NO acepta uno
//     más viejo que el que ya tiene: devuelve el vigente para que la pantalla
//     se ponga al día.
// ============================================================================

var BORRADOR_ARQUEO = { PREFIJO: 'arqueo_borrador', PARTE: 8000, MAX_PARTES: 30 };

function _leerBorradorArqueo(props) {
  const meta = props.getProperty(BORRADOR_ARQUEO.PREFIJO + '_meta');
  if (!meta) return null;
  let m;
  try { m = JSON.parse(meta); } catch (e) { return null; }
  let datos = '';
  for (let i = 0; i < (m.partes || 0); i++) {
    const parte = props.getProperty(BORRADOR_ARQUEO.PREFIJO + '_' + i);
    if (parte === null) return null;   // incompleto: no se entrega a medias
    datos += parte;
  }
  return { ts: Number(m.ts) || 0, datos: datos };
}

/**
 * Guarda el borrador del arqueo si es más nuevo que el guardado.
 * @param {{ts: number, datos: string}} borrador
 * @returns {{success: boolean, ignorado?: boolean, vigente?: Object, error?: string}}
 */
function guardarBorradorArqueo(borrador) {
  const b = borrador || {};
  const ts = Number(b.ts);
  const datos = String(b.datos || '');
  if (!(ts > 0)) return { success: false, error: 'Borrador sin versión.' };
  const partes = Math.ceil(datos.length / BORRADOR_ARQUEO.PARTE);
  if (partes > BORRADOR_ARQUEO.MAX_PARTES) {
    return { success: false, error: 'El borrador es demasiado grande para la nube; queda guardado en este equipo.' };
  }
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return { success: false, error: 'Ocupado; se reintenta.' };
  try {
    const props = PropertiesService.getScriptProperties();
    const actual = _leerBorradorArqueo(props);
    if (actual && actual.ts > ts) return { success: true, ignorado: true, vigente: actual };
    const nuevos = {};
    for (let i = 0; i < partes; i++) {
      nuevos[BORRADOR_ARQUEO.PREFIJO + '_' + i] = datos.slice(i * BORRADOR_ARQUEO.PARTE, (i + 1) * BORRADOR_ARQUEO.PARTE);
    }
    nuevos[BORRADOR_ARQUEO.PREFIJO + '_meta'] = JSON.stringify({ ts: ts, partes: partes });
    props.setProperties(nuevos);   // todo junto
    // Partes sobrantes de un borrador anterior más largo
    const metaVieja = actual ? Math.ceil(actual.datos.length / BORRADOR_ARQUEO.PARTE) : 0;
    for (let i = partes; i < metaVieja; i++) props.deleteProperty(BORRADOR_ARQUEO.PREFIJO + '_' + i);
    return { success: true };
  } catch (e) {
    Logger.log('[CAJA] guardarBorradorArqueo: ' + e.message);
    return { success: false, error: e.message };
  } finally {
    lock.releaseLock();
  }
}

/** @returns {{success: boolean, borrador: ({ts: number, datos: string}|null)}} */
function obtenerBorradorArqueo() {
  try {
    return { success: true, borrador: _leerBorradorArqueo(PropertiesService.getScriptProperties()) };
  } catch (e) {
    return { success: false, borrador: null, error: e.message };
  }
}

function eliminarBorradorArqueo() {
  try {
    const props = PropertiesService.getScriptProperties();
    const actual = _leerBorradorArqueo(props);
    const n = actual ? Math.ceil(actual.datos.length / BORRADOR_ARQUEO.PARTE) : BORRADOR_ARQUEO.MAX_PARTES;
    for (let i = 0; i < n; i++) props.deleteProperty(BORRADOR_ARQUEO.PREFIJO + '_' + i);
    props.deleteProperty(BORRADOR_ARQUEO.PREFIJO + '_meta');
    return { success: true };
  } catch (e) {
    return { success: false, error: e.message };
  }
}
