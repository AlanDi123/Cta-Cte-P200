/**
 * ============================================================================
 * CONTABILIDAD - CAJA DIARIA - SISTEMA SOL & VERDE
 * ============================================================================
 * Módulo de Caja Diaria con ciclo de vida formal (apertura / cierre /
 * reapertura), movimientos automáticos calculados desde las fuentes
 * originales (Movimientos + Transferencias), movimientos manuales con
 * validación estricta, historial inmutable y sistema de impresión por
 * PrintContext.
 *
 * Arquitectura:
 *   1. CajaDiariaRepository   → acceso a hoja CAJA_DIARIA
 *   2. CajaMovManualRepository → acceso a hoja CAJA_MOV_MANUAL
 *   3. CajaDiariaService       → lógica de negocio pura (sin I/O de hoja)
 *   4. Funciones públicas      → expuestas al frontend via google.script.run
 * ============================================================================
 */

// ============================================================================
// 1. REPOSITORIO DE CAJA DIARIA
// ============================================================================

const CajaDiariaRepository = {

  /**
   * Obtiene (o crea) la hoja CAJA_DIARIA.
   * @returns {GoogleAppsScript.Spreadsheet.Sheet}
   */
  getHoja: function() {
    const ss = getSpreadsheet();
    let hoja = ss.getSheetByName(CONFIG.HOJAS.CAJA_DIARIA);

    if (!hoja) {
      hoja = ss.insertSheet(CONFIG.HOJAS.CAJA_DIARIA);
      hoja.appendRow([
        'ID', 'FECHA', 'CAJA_INICIAL', 'CAJA_FINAL', 'ESTADO',
        'CAJA_SIGUIENTE', 'RAZON_REAPERTURA', 'RAZON_DIFERENCIA',
        'USUARIO', 'TIMESTAMP_APERTURA', 'TIMESTAMP_CIERRE', 'FORMATO'
      ]);
      hoja.getRange(1, 1, 1, 12)
        .setFontWeight('bold')
        .setBackground('#2E7D32')
        .setFontColor('#FFFFFF');
      hoja.setFrozenRows(1);
      // Dar formato de fecha a las columnas correspondientes
      hoja.getRange('B:B').setNumberFormat('dd/MM/yyyy');
    } else if (hoja.getLastColumn() < 12) {
      // Hojas anteriores: se agrega la columna FORMATO
      hoja.getRange(1, 12).setValue('FORMATO').setFontWeight('bold').setBackground('#2E7D32').setFontColor('#FFFFFF');
    }

    return hoja;
  },

  /**
   * Genera un ID autoincremental.
   * @returns {number}
   */
  generarId: function() {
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
   * Convierte una fila de Sheets en un objeto Caja tipado.
   * @param {Array} fila
   * @returns {Object}
   */
  _filaAObjeto: function(fila) {
    const C = CONFIG.COLS_CAJA_DIARIA;
    const fechaVal = fila[C.FECHA];
    const tsAp = fila[C.TIMESTAMP_APERTURA];
    const tsCi = fila[C.TIMESTAMP_CIERRE];
    return {
      id:               fila[C.ID],
      fecha:            fechaVal instanceof Date ? formatearFechaLocal(fechaVal) : String(fechaVal || ''),
      cajaInicial:      Number(fila[C.CAJA_INICIAL]) || 0,
      cajaFinal:        Number(fila[C.CAJA_FINAL])   || 0,
      estado:           fila[C.ESTADO]              || CONFIG.ESTADOS_CAJA.CERRADA,
      cajaSiguiente:    Number(fila[C.CAJA_SIGUIENTE]) || 0,
      razonReapertura:  String(fila[C.RAZON_REAPERTURA] || ''),
      razonDiferencia:  String(fila[C.RAZON_DIFERENCIA] || ''),
      usuario:          String(fila[C.USUARIO] || ''),
      timestampApertura: tsAp instanceof Date ? tsAp.toISOString() : '',
      timestampCierre:   tsCi instanceof Date ? tsCi.toISOString() : '',
      formato:           String(fila[C.FORMATO] || '')
    };
  },

  // Clave de caché por ejecución. obtenerActiva, obtenerPorFecha y
  // obtenerPorId derivan todas de obtenerTodas, y cada una hacía su propio
  // getDataRange() de la hoja completa: abrirCajaDiaria llegaba a leerla TRES
  // veces seguidas, con el candado tomado. Con caché de ejecución se lee una.
  _CACHE_KEY: 'caja_diaria_todas',

  /**
   * Obtiene todas las cajas registradas.
   * @returns {Array<Object>}
   */
  obtenerTodas: function() {
    const cacheado = RequestCache.get(this._CACHE_KEY);
    if (cacheado !== undefined && Array.isArray(cacheado)) return cacheado;

    const hoja = this.getHoja();
    const datos = hoja.getDataRange().getValues();
    const resultado = (datos.length <= 1)
      ? []
      : datos.slice(1).map(fila => this._filaAObjeto(fila)).filter(c => c.id);

    RequestCache.set(this._CACHE_KEY, resultado);
    return resultado;
  },

  /** Descarta la caché de obtenerTodas. Obligatorio tras cada escritura. */
  _invalidarCache: function() {
    RequestCache.invalidar(this._CACHE_KEY);
  },

  /**
   * Devuelve la caja con estado ABIERTA, o null si no existe.
   * @returns {Object|null}
   */
  obtenerActiva: function() {
    return this.obtenerTodas().find(c => c.estado === CONFIG.ESTADOS_CAJA.ABIERTA) || null;
  },

  /**
   * Busca una caja por fecha exacta (YYYY-MM-DD).
   * @param {string} fecha
   * @returns {Object|null}
   */
  obtenerPorFecha: function(fecha) {
    return this.obtenerTodas().find(c => c.fecha === fecha) || null;
  },

  /**
   * Busca una caja por ID.
   * @param {number} id
   * @returns {Object|null}
   */
  obtenerPorId: function(id) {
    return this.obtenerTodas().find(c => c.id === id) || null;
  },

  /**
   * Crea una nueva caja en la hoja.
   * @param {{ fecha: string, cajaInicial: number }} datos
   * @returns {Object} Caja creada
   */
  crear: function(datos) {
    const hoja = this.getHoja();
    const C = CONFIG.COLS_CAJA_DIARIA;
    const id = this.generarId();
    const usuario = Session.getActiveUser().getEmail();
    const ahora = new Date();

    const fila = Array(12).fill('');
    fila[C.FORMATO]           = 'HOJA';
    fila[C.ID]                = id;
    fila[C.FECHA]             = parsearFechaLocal(datos.fecha);
    fila[C.CAJA_INICIAL]      = datos.cajaInicial || 0;
    fila[C.CAJA_FINAL]        = 0;
    fila[C.ESTADO]            = CONFIG.ESTADOS_CAJA.ABIERTA;
    fila[C.CAJA_SIGUIENTE]    = 0;
    fila[C.RAZON_REAPERTURA]  = '';
    fila[C.RAZON_DIFERENCIA]  = '';
    fila[C.USUARIO]           = usuario;
    fila[C.TIMESTAMP_APERTURA]= ahora;
    fila[C.TIMESTAMP_CIERRE]  = '';

    hoja.appendRow(fila);
    this._invalidarCache();

    return {
      id,
      fecha: datos.fecha,
      cajaInicial: datos.cajaInicial || 0,
      cajaFinal: 0,
      estado: CONFIG.ESTADOS_CAJA.ABIERTA,
      cajaSiguiente: 0,
      razonReapertura: '',
      razonDiferencia: '',
      usuario,
      timestampApertura: ahora.toISOString(),
      timestampCierre: '',
      formato: 'HOJA'
    };
  },

  /**
   * Actualiza campos individuales de una fila identificada por ID.
   * @param {number} id
   * @param {Object} campos - Mapa { indiceColumna: valor }
   * @returns {boolean}
   */
  actualizarFila: function(id, campos) {
    const hoja = this.getHoja();
    const datos = hoja.getDataRange().getValues();
    const C = CONFIG.COLS_CAJA_DIARIA;
    const numColumnas = datos[0] ? datos[0].length : 20; // columnas totales de la hoja

    for (let i = 1; i < datos.length; i++) {
      if (datos[i][C.ID] === id) {
        const filaHoja = i + 1;
        // M-02: Copiar la fila actual como base
        const filaActualizada = datos[i].slice(); // shallow copy del array

        // Aplicar todos los cambios en memoria
        for (const [col, valor] of Object.entries(campos)) {
          filaActualizada[Number(col)] = valor;
        }

        // M-02: Una única escritura para todos los campos cambiados
        hoja.getRange(filaHoja, 1, 1, numColumnas).setValues([filaActualizada]);
        this._invalidarCache();
        return true;
      }
    }
    return false;
  }
};


// ============================================================================
// 2. REPOSITORIO DE MOVIMIENTOS MANUALES
// ============================================================================

const CajaMovManualRepository = {

  /**
   * Obtiene (o crea) la hoja CAJA_MOV_MANUAL.
   * @returns {GoogleAppsScript.Spreadsheet.Sheet}
   */
  getHoja: function() {
    const ss = getSpreadsheet();
    let hoja = ss.getSheetByName(CONFIG.HOJAS.CAJA_MOV_MANUAL);

    if (!hoja) {
      hoja = ss.insertSheet(CONFIG.HOJAS.CAJA_MOV_MANUAL);
      hoja.appendRow(['ID', 'CAJA_ID', 'TIPO', 'DESCRIPCION', 'MONTO', 'USUARIO', 'TIMESTAMP']);
      hoja.getRange(1, 1, 1, 7)
        .setFontWeight('bold')
        .setBackground('#FF6F00')
        .setFontColor('#FFFFFF');
      hoja.setFrozenRows(1);
    }

    return hoja;
  },

  /**
   * Genera un ID autoincremental.
   * @returns {number}
   */
  generarId: function() {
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
   * Devuelve todos los movimientos manuales de una caja.
   * @param {number} cajaId
   * @returns {Array<Object>}
   */
  obtenerPorCaja: function(cajaId) {
    return this.obtenerTodos().filter(m => m.cajaId === cajaId);
  },

  /** Todos los movimientos manuales (una sola lectura de la hoja). */
  obtenerTodos: function() {
    const hoja = this.getHoja();
    const datos = hoja.getDataRange().getValues();
    const C = CONFIG.COLS_CAJA_MOV;
    if (datos.length <= 1) return [];

    return datos.slice(1)
      .filter(fila => fila[C.ID])
      .map(fila => ({
        id:          fila[C.ID],
        cajaId:      fila[C.CAJA_ID],
        tipo:        fila[C.TIPO],
        descripcion: String(fila[C.DESCRIPCION] || ''),
        monto:       Number(fila[C.MONTO]) || 0,
        usuario:     String(fila[C.USUARIO] || ''),
        timestamp:   fila[C.TIMESTAMP] instanceof Date ? fila[C.TIMESTAMP].toISOString() : ''
      }));
  },

  /**
   * Agrega un movimiento manual a una caja.
   * @param {number} cajaId
   * @param {{ tipo: string, descripcion: string, monto: number }} mov
   * @returns {Object} Movimiento creado
   */
  agregar: function(cajaId, mov) {
    // Generar el ID y escribir la fila tienen que ser una sola operación
    // atómica. Sin candado, dos gastos cargados a la vez obtenían el MISMO id
    // (ambos leían el mismo máximo antes de que el otro escribiera), y a partir
    // de ahí eliminar(id) borraba la primera coincidencia: el movimiento
    // equivocado.
    const lock = LockService.getScriptLock();
    let lockAdquirido = false;

    try {
      lock.waitLock(30000);
      lockAdquirido = true;

      const hoja = this.getHoja();
      const C = CONFIG.COLS_CAJA_MOV;
      const id = this.generarId();
      const usuario = Session.getActiveUser().getEmail();
      const ahora = new Date();

      const fila = Array(7).fill('');
      fila[C.ID]          = id;
      fila[C.CAJA_ID]     = cajaId;
      fila[C.TIPO]        = mov.tipo;
      fila[C.DESCRIPCION] = mov.descripcion || '';
      fila[C.MONTO]       = mov.monto;
      fila[C.USUARIO]     = usuario;
      fila[C.TIMESTAMP]   = ahora;

      hoja.appendRow(fila);
      return { id, cajaId, ...mov, usuario, timestamp: ahora.toISOString() };

    } finally {
      if (lockAdquirido) lock.releaseLock();
    }
  },

  /**
   * Elimina un movimiento manual por ID.
   * @param {number} id
   * @returns {boolean}
   */
  eliminar: function(id) {
    const hoja = this.getHoja();
    const datos = hoja.getDataRange().getValues();
    const C = CONFIG.COLS_CAJA_MOV;
    for (let i = 1; i < datos.length; i++) {
      if (datos[i][C.ID] === id) {
        hoja.deleteRow(i + 1);
        return true;
      }
    }
    return false;
  }
};


// ============================================================================
// 3. CAPA DE SERVICIO (LÓGICA DE NEGOCIO PURA — SIN I/O DE HOJA)
// ============================================================================

const CajaDiariaService = {

  /**
   * Calcula los movimientos AUTOMÁTICOS de un día, siempre desde fuente.
   * Nunca usa datos almacenados en la caja.
   *
   * Automáticos:
   *   - Pagos de clientes (HABER en MovimientosRepository)
   *   - Fiados del día   (DEBE  en MovimientosRepository)
   *   - Transferencias   (todas de la fecha, incluye A y CF)
   *
   * @param {string} fecha - Formato YYYY-MM-DD
   * @returns {Object}
   */
  calcularAutomaticos: function(fecha, fuentes) {
    // Movimientos de cuenta corriente del día. Con 'fuentes' (precargadas para un
    // rango, p. ej. el historial) no se vuelve a leer la hoja por cada caja.
    const movsDia = fuentes
      ? fuentes.movs.filter(m => m.fecha === fecha)
      : MovimientosRepository.obtenerPorRango(fecha, fecha);
    const detallePagos  = movsDia.filter(m => m.tipo === 'HABER');
    const detalleFiados = movsDia.filter(m => m.tipo === 'DEBE');
    const totalPagos  = detallePagos .reduce((s, m) => s + (Number(m.monto) || 0), 0);
    const totalFiados = detalleFiados.reduce((s, m) => s + (Number(m.monto) || 0), 0);

    // Transferencias del día (incluye Factura A y Consumidor Final)
    const transfersDia = fuentes
      ? fuentes.transfers.filter(t => t.fecha === fecha)
      : TransferenciasRepository.obtenerPorFecha(fecha);
    const totalTransferencias = transfersDia.reduce((s, t) => s + (Number(t.monto) || 0), 0);

    return {
      totalPagos,
      totalFiados,
      totalTransferencias,
      detallePagos:   detallePagos .map(m => ({ cliente: m.cliente,  monto: m.monto, obs: m.obs || '' })),
      detalleFiados:  detalleFiados.map(m => ({ cliente: m.cliente,  monto: m.monto, obs: m.obs || '' })),
      detalleTransferencias: transfersDia.map(t => ({ cliente: t.cliente, monto: t.monto, banco: t.banco || '' }))
    };
  },

  /**
   * Calcula el resumen financiero completo de una caja.
   *
   * Fórmula central:
   *   cajaCalculada = cajaInicial + totalIngresos − totalEgresos − cajaSiguiente
   *   diferencia    = cajaFinal − cajaCalculada
   *
   * Ingresos: pagos + movimientosManuales HABER
   * Egresos : transferencias (van al banco) + fiados + movimientosManuales DEBE + cajaSiguiente
   *
   * @param {Object} caja         - Objeto caja (con cajaInicial, cajaFinal y cajaSiguiente)
   * @param {Array}  movManuales  - Array de movimientos manuales
   * @param {Object} automaticos  - Resultado de calcularAutomaticos()
   * @returns {Object}
   */
  calcularResumen: function(caja, movManuales, automaticos) {
    const manualHaber = movManuales
      .filter(m => m.tipo === 'HABER')
      .reduce((s, m) => s + (Number(m.monto) || 0), 0);
    const manualDebe = movManuales
      .filter(m => m.tipo === 'DEBE')
      .reduce((s, m) => s + (Number(m.monto) || 0), 0);

    // Transferencias son EGRESO: el dinero va al banco, no queda físicamente en caja
    const totalIngresos   = automaticos.totalPagos + manualHaber;
    const totalEgresos    = automaticos.totalFiados + manualDebe + automaticos.totalTransferencias;
    // Caja del día siguiente: sale físicamente de la caja para la próxima apertura
    const cajaSiguiente   = Number(caja.cajaSiguiente) || 0;
    const cajaCalculada   = restaFinanciera(
      restaFinanciera(sumaFinanciera(caja.cajaInicial, totalIngresos), totalEgresos),
      cajaSiguiente
    );
    const cajaFinal       = Number(caja.cajaFinal) || 0;
    const diferencia      = restaFinanciera(cajaFinal, cajaCalculada);
    const hayDiferencia   = Math.abs(diferencia) >= 0.01; // umbral de 1 centavo, no 0.009

    return {
      cajaInicial:          caja.cajaInicial,
      totalPagos:           automaticos.totalPagos,
      totalFiados:          automaticos.totalFiados,
      totalTransferencias:  automaticos.totalTransferencias,
      cajaSiguiente,
      manualHaber,
      manualDebe,
      totalIngresos,
      totalEgresos,
      cajaCalculada,
      cajaFinal,
      diferencia,
      hayDiferencia
    };
  },

  /**
   * La cajaInicial siempre es editable. El valor del cajaSiguiente anterior
   * se usa como sugerencia en el frontend pero el usuario puede modificarlo.
   * @returns {boolean} Siempre true
   */
  cajaInicialEditable: function() {
    return true;
  }

};


// ============================================================================
// 4. FUNCIONES PÚBLICAS — EXPUESTAS AL FRONTEND via google.script.run
// ============================================================================

/**
 * Abre una nueva Caja Diaria.
 *
 * Reglas:
 *  - Solo puede existir UNA caja con estado ABIERTA en todo el sistema.
 *  - No puede existir otra caja para la misma fecha.
 *  - Si el cierre anterior seteó cajaSiguiente, ese valor se aplica como
 *    cajaInicial y no puede ser modificado por el usuario.
 *
 * @param {{ fecha: string, cajaInicial: number }} datos
 * @returns {{ success: boolean, caja?: Object, cajaInicialBloqueada?: boolean, error?: string }}
 */
function abrirCajaDiaria(datos) {
  // El candado se declara FUERA del try para que el finally pueda liberarlo.
  // Antes se declaraba dentro y no se liberaba en ninguna salida por error.
  const lock = LockService.getScriptLock();
  let lockAdquirido = false;

  try {
    lock.waitLock(30000);
    lockAdquirido = true;

    // Verificar que no existe caja abierta
    const cajaActiva = CajaDiariaRepository.obtenerActiva();
    if (cajaActiva) {
      return {
        success: false,
        error: 'Ya hay una caja abierta para el ' +
               formatearFecha(parsearFechaLocal(cajaActiva.fecha)) +
               '. Ciérrela antes de abrir una nueva.'
      };
    }

    // Verificar que no existe caja para esa fecha
    if (CajaDiariaRepository.obtenerPorFecha(datos.fecha)) {
      return {
        success: false,
        error: 'Ya existe una caja registrada para esa fecha. Puede reabrirla si lo necesita.'
      };
    }

    // Evaluar cajaSiguiente del último cierre para sugerencia
    const todas = CajaDiariaRepository.obtenerTodas();
    const cerradas = todas
      .filter(c => c.estado === CONFIG.ESTADOS_CAJA.CERRADA)
      .sort((a, b) => b.fecha.localeCompare(a.fecha));
    const cajaSiguientePrevio = cerradas.length > 0 ? cerradas[0].cajaSiguiente : 0;
    // Usar el valor ingresado por el usuario; si no ingresó nada, usar el sugerido
    const cajaInicialEfectiva = (datos.cajaInicial > 0) ? datos.cajaInicial : (cajaSiguientePrevio || 0);
    const cajaInicialBloqueada = false; // Siempre editable

    const nueva = CajaDiariaRepository.crear({
      fecha: datos.fecha,
      cajaInicial: cajaInicialEfectiva
    });

    return {
      success: true,
      caja: nueva,
      cajaInicialBloqueada,
      mensaje: 'Caja abierta correctamente'
    };

  } catch (error) {
    Logger.log('Error en abrirCajaDiaria: ' + error.message);
    return { success: false, error: error.message };
  } finally {
    if (lockAdquirido) lock.releaseLock();
  }
}

/**
 * Cierra una Caja Diaria.
 *
 * Recalcula todos los movimientos automáticos desde las fuentes originales
 * (ignora cualquier caché) antes de registrar el cierre.
 *
 * @param {number} id
 * @param {{ cajaFinal: number, cajaSiguiente?: number, razonDiferencia?: string }} datos
 * @returns {{ success: boolean, resumen?: Object, requiereRazon?: boolean, error?: string }}
 */
function cerrarCajaDiaria(id, datos) {
  // Declarado fuera del try para que el finally pueda liberarlo
  const lock = LockService.getScriptLock();
  let lockAdquirido = false;

  try {
    lock.waitLock(30000);
    lockAdquirido = true;

    const caja = CajaDiariaRepository.obtenerPorId(id);
    if (!caja) {
      return { success: false, error: 'Caja no encontrada.' };
    }
    if (caja.estado !== CONFIG.ESTADOS_CAJA.ABIERTA) {
      return { success: false, error: 'La caja ya está cerrada.' };
    }

    // Formato hoja: cierra con los retiros contra lo que debería haber
    const hidratada = CajaHojaService.hidratar(caja);
    if (hidratada.formato === 'HOJA') {
      const res = hidratada.resumen;
      if (res.hayDiferencia && !String(datos.razonDiferencia || '').trim()) {
        return {
          success: false, requiereRazon: true, diferencia: res.diferencia, esperado: res.esperado,
          error: (res.diferencia < 0 ? 'Faltan ' : 'Sobran ') + formatearMonto(Math.abs(res.diferencia)) + '. Indicá el motivo.'
        };
      }
      const CH = CONFIG.COLS_CAJA_DIARIA;
      CajaDiariaRepository.actualizarFila(id, {
        [CH.CAJA_FINAL]:       res.retiros,
        [CH.ESTADO]:           CONFIG.ESTADOS_CAJA.CERRADA,
        [CH.RAZON_DIFERENCIA]: String(datos.razonDiferencia || '').trim(),
        [CH.TIMESTAMP_CIERRE]: new Date(),
        [CH.FORMATO]:          'HOJA'
      });
      AuditLogger.registrar({
        modulo: 'CONTABILIDAD', operacion: 'CERRAR_CAJA', entidadId: id, entidadDesc: 'Caja fecha: ' + caja.fecha,
        antes: { estado: 'ABIERTA' },
        despues: { estado: 'CERRADA', esperado: res.esperado, retiros: res.retiros, diferencia: res.diferencia },
        montoImpacto: res.retiros
      });
      return { success: true, resumen: res, mensaje: 'Caja cerrada correctamente.' };
    }

    // Formato anterior: siempre recalcular desde fuente; incluir cajaSiguiente como egreso
    const automaticos = CajaDiariaService.calcularAutomaticos(caja.fecha);
    const movManuales  = CajaMovManualRepository.obtenerPorCaja(id);
    const resumen      = CajaDiariaService.calcularResumen(
      { ...caja, cajaFinal: datos.cajaFinal || 0, cajaSiguiente: datos.cajaSiguiente || 0 },
      movManuales,
      automaticos
    );

    // Exigir razonDiferencia si hay desfasaje
    if (resumen.hayDiferencia && !datos.razonDiferencia) {
      return {
        success: false,
        requiereRazon: true,
        diferencia: resumen.diferencia,
        cajaCalculada: resumen.cajaCalculada,
        error: 'Existe una diferencia de ' + formatearMonto(resumen.diferencia) +
               '. Debe ingresar el motivo.'
      };
    }

    const C = CONFIG.COLS_CAJA_DIARIA;
    CajaDiariaRepository.actualizarFila(id, {
      [C.CAJA_FINAL]:        datos.cajaFinal || 0,
      [C.ESTADO]:            CONFIG.ESTADOS_CAJA.CERRADA,
      [C.CAJA_SIGUIENTE]:    datos.cajaSiguiente || 0,
      [C.RAZON_DIFERENCIA]:  datos.razonDiferencia || '',
      [C.TIMESTAMP_CIERRE]:  new Date()
    });

    // M-06: Auditoría de cierre de caja
    AuditLogger.registrar({
      modulo:      'CONTABILIDAD',
      operacion:   'CERRAR_CAJA',
      entidadId:   id,
      entidadDesc: 'Caja fecha: ' + caja.fecha,
      antes:       { estado: 'ABIERTA' },
      despues:     { estado: 'CERRADA', cajaFinal: datos.cajaFinal || 0, diferencia: resumen.diferencia },
      montoImpacto: datos.cajaFinal || 0
    });

    return { success: true, resumen, mensaje: 'Caja cerrada correctamente.' };

  } catch (error) {
    Logger.log('Error en cerrarCajaDiaria: ' + error.message);
    return { success: false, error: error.message };
  } finally {
    if (lockAdquirido) lock.releaseLock();
  }
}

/**
 * Reabre una Caja Diaria cerrada.
 *
 * Reglas:
 *  - La razón de reapertura es OBLIGATORIA (mínimo 3 caracteres).
 *  - No puede existir otra caja ABIERTA en el sistema.
 *
 * @param {number} id
 * @param {string} razon
 * @returns {{ success: boolean, error?: string }}
 */
function reabrirCajaDiaria(id, razon) {
  if (!razon || razon.trim().length < 3) {
    return { success: false, error: 'Debe ingresar una razón para reabrir la caja (mínimo 3 caracteres).' };
  }

  const lock = LockService.getScriptLock();
  let lockAdquirido = false;
  try {
    lock.waitLock(15000);
    lockAdquirido = true;

    const caja = CajaDiariaRepository.obtenerPorId(id);
    if (!caja) {
      return { success: false, error: 'Caja no encontrada.' };
    }
    if (caja.estado !== CONFIG.ESTADOS_CAJA.CERRADA) {
      return { success: false, error: 'La caja ya está abierta.' };
    }

    // Verificación de caja activa DENTRO del lock para evitar race condition
    const cajaActiva = CajaDiariaRepository.obtenerActiva();
    if (cajaActiva && cajaActiva.id !== id) {
      return {
        success: false,
        error: 'Existe otra caja abierta (fecha: ' + cajaActiva.fecha + '). Ciérrela primero.'
      };
    }

    const C = CONFIG.COLS_CAJA_DIARIA;
    CajaDiariaRepository.actualizarFila(id, {
      [C.ESTADO]:           CONFIG.ESTADOS_CAJA.ABIERTA,
      [C.RAZON_REAPERTURA]: razon.trim(),
      [C.CAJA_FINAL]:       0,
      [C.TIMESTAMP_CIERRE]: ''
    });

    Logger.log('[CONTABILIDAD] Caja #' + id + ' reabierta. Razón: ' + razon.trim());
    return { success: true, mensaje: 'Caja reabierta correctamente.' };

  } catch (error) {
    Logger.log('Error en reabrirCajaDiaria: ' + error.message);
    return { success: false, error: error.message };
  } finally {
    if (lockAdquirido) lock.releaseLock();
  }
}

/**
 * Agrega un movimiento MANUAL a una caja abierta.
 *
 * Reglas estrictas:
 *  - La caja debe estar ABIERTA.
 *  - El monto debe ser estrictamente mayor a 0 (montos negativos prohibidos).
 *  - El tipo debe ser 'HABER' (ingreso) o 'DEBE' (egreso).
 *
 * @param {number} cajaId
 * @param {{ tipo: string, descripcion: string, monto: number }} mov
 * @returns {{ success: boolean, movimiento?: Object, error?: string }}
 */
function agregarMovimientoCajaDiaria(cajaId, mov) {
  try {
    const caja = CajaDiariaRepository.obtenerPorId(cajaId);
    if (!caja) return { success: false, error: 'Caja no encontrada.' };
    if (caja.estado !== CONFIG.ESTADOS_CAJA.ABIERTA) {
      return { success: false, error: 'No se pueden agregar movimientos a una caja cerrada.' };
    }

    const monto = Number(mov.monto);
    if (isNaN(monto) || monto <= 0) {
      return {
        success: false,
        error: 'El monto debe ser mayor a cero. Los importes negativos o cero están prohibidos.'
      };
    }
    if (mov.tipo !== 'HABER' && mov.tipo !== 'DEBE') {
      return { success: false, error: 'Tipo inválido. Use HABER (ingreso) o DEBE (egreso).' };
    }
    if (!mov.descripcion || !mov.descripcion.trim()) {
      return { success: false, error: 'La descripción del movimiento es obligatoria.' };
    }

    const resultado = CajaMovManualRepository.agregar(cajaId, { ...mov, monto });
    return { success: true, movimiento: resultado };

  } catch (error) {
    Logger.log('Error en agregarMovimientoCajaDiaria: ' + error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Elimina un movimiento manual de una caja ABIERTA.
 *
 * @param {number} movId
 * @param {number} cajaId
 * @returns {{ success: boolean, error?: string }}
 */
function eliminarMovimientoCajaDiaria(movId, cajaId) {
  try {
    const caja = CajaDiariaRepository.obtenerPorId(cajaId);
    if (!caja) return { success: false, error: 'Caja no encontrada.' };
    if (caja.estado !== CONFIG.ESTADOS_CAJA.ABIERTA) {
      return { success: false, error: 'No se pueden eliminar movimientos de una caja cerrada.' };
    }

    const ok = CajaMovManualRepository.eliminar(movId);
    return ok
      ? { success: true }
      : { success: false, error: 'Movimiento no encontrado.' };

  } catch (error) {
    Logger.log('Error en eliminarMovimientoCajaDiaria: ' + error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Obtiene la caja activa con todos sus datos hidratados.
 * Siempre recalcula los movimientos automáticos desde fuente.
 *
 * @returns {{ success: boolean, caja: Object|null, error?: string }}
 */
function obtenerCajaDiariaActiva() {
  try {
    const caja = CajaDiariaRepository.obtenerActiva();
    if (!caja) return { success: true, caja: null };
    return { success: true, caja: CajaHojaService.hidratar(caja) };

  } catch (error) {
    Logger.log('Error en obtenerCajaDiariaActiva: ' + error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Obtiene el detalle completo de una caja por ID.
 * Siempre recalcula los automáticos desde fuente (cubre el caso de
 * transferencias editadas o eliminadas DESPUÉS del cierre).
 *
 * @param {number} id
 * @returns {{ success: boolean, caja?: Object, error?: string }}
 */
function obtenerDetalleCajaDiaria(id) {
  try {
    const caja = CajaDiariaRepository.obtenerPorId(id);
    if (!caja) return { success: false, error: 'Caja no encontrada.' };
    return { success: true, caja: CajaHojaService.hidratar(caja) };

  } catch (error) {
    Logger.log('Error en obtenerDetalleCajaDiaria: ' + error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Obtiene el historial de cajas ordenado del más reciente al más antiguo.
 * No incluye movimientos detallados (optimizado para listado).
 *
 * @param {number} [limite] - 0 = sin límite
 * @returns {{ success: boolean, cajas: Array, total: number, error?: string }}
 */
function obtenerHistorialCajaDiaria(limite) {
  try {
    const todas = CajaDiariaRepository.obtenerTodas();
    const ordenadas = todas.slice().sort((a, b) => b.fecha.localeCompare(a.fecha));
    const lista  = (limite && limite > 0) ? ordenadas.slice(0, limite) : ordenadas;
    if (!lista.length) return { success: true, cajas: [], total: todas.length };

    // Cuenta corriente y transferencias del rango, leídas UNA vez
    const desde = lista[lista.length - 1].fecha, hasta = lista[0].fecha;
    const fuentes = {
      movs: MovimientosRepository.obtenerPorRango(desde, hasta),
      transfers: TransferenciasRepository.obtenerTodas(0).filter(t => t.fecha >= desde && t.fecha <= hasta)
    };
    const todasLineas = CajaLineasRepository._todas();
    const todosManuales = CajaMovManualRepository.obtenerTodos();
    const cajas = lista.map(function(caja) {
      const lineas = todasLineas.filter(l => l.cajaId === caja.id);
      const movManuales = todosManuales.filter(m => m.cajaId === caja.id);
      const automaticos = CajaDiariaService.calcularAutomaticos(caja.fecha, fuentes);
      const formato = CajaHojaService.esHoja(caja, lineas, movManuales) ? 'HOJA' : 'ANTERIOR';
      const resumen = formato === 'HOJA'
        ? CajaHojaService.resumen(caja, lineas, automaticos)
        : CajaDiariaService.calcularResumen(caja, movManuales, automaticos);
      return Object.assign({}, caja, { formato: formato, resumen: resumen });
    });
    return { success: true, cajas: cajas, total: todas.length };

  } catch (error) {
    Logger.log('Error en obtenerHistorialCajaDiaria: ' + error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Actualiza la cajaInicial de una caja ABIERTA.
 * Sólo permitido si el día anterior NO seteó cajaSiguiente.
 *
 * @param {number} cajaId
 * @param {number} cajaInicial
 * @returns {{ success: boolean, error?: string }}
 */
function actualizarCajaInicial(cajaId, cajaInicial) {
  try {
    const caja = CajaDiariaRepository.obtenerPorId(cajaId);
    if (!caja) return { success: false, error: 'Caja no encontrada.' };
    if (caja.estado !== CONFIG.ESTADOS_CAJA.ABIERTA) {
      return { success: false, error: 'No se puede editar una caja cerrada.' };
    }

    const C = CONFIG.COLS_CAJA_DIARIA;
    CajaDiariaRepository.actualizarFila(cajaId, { [C.CAJA_INICIAL]: Number(cajaInicial) || 0 });
    return { success: true, caja: CajaHojaService.hidratar(CajaDiariaRepository.obtenerPorId(cajaId)) };

  } catch (error) {
    Logger.log('Error en actualizarCajaInicial: ' + error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Devuelve las descripciones únicas de los movimientos manuales previos.
 * Usado para autocompletar en el modal de nuevo movimiento.
 *
 * @returns {{ success: boolean, descripciones: Array<string>, error?: string }}
 */
function obtenerDescripcionesMovManual() {
  try {
    const hoja = CajaMovManualRepository.getHoja();
    const datos = hoja.getDataRange().getValues();
    const C = CONFIG.COLS_CAJA_MOV;

    if (datos.length <= 1) return { success: true, descripciones: [] };

    const set = new Set();
    for (let i = 1; i < datos.length; i++) {
      const desc = String(datos[i][C.DESCRIPCION] || '').trim();
      if (desc) set.add(desc);
    }

    const descripciones = Array.from(set).sort();
    return { success: true, descripciones };

  } catch (error) {
    Logger.log('Error en obtenerDescripcionesMovManual: ' + error.message);
    return { success: false, descripciones: [], error: error.message };
  }
}

// ============================================================================
// 5. CAJA CON EL FORMATO DE LA HOJA MANUAL
//
// Igual que la hoja en papel:
//   ENTRADAS: caja inicial + cuenta corriente (pagos, automático) + ventas
//   SALIDAS : cuenta corriente (fiados, automático) + transferencias + vacíos
//             pagados + vales del día + vales días anteriores + gastos + pagos
//             internos + sueldos + piso + caja para mañana
//   Debería haber = entradas − salidas
//   Diferencia    = retiros − debería haber   (negativa = faltan, positiva = sobran)
//
// Todo se carga a mano salvo la cuenta corriente, que sale SIEMPRE de los
// movimientos del sistema. Las transferencias cargadas acá quedan también en
// Facturación (una sola carga, sin duplicar).
//
// Las cajas cerradas antes de este formato se siguen mostrando con sus números
// de entonces (movimientos manuales DEBE/HABER y transferencias automáticas).
// ============================================================================

/** Conceptos de la hoja. unico = un solo monto por caja (se reemplaza al editar). */
var CONCEPTOS_CAJA = {
  VENTAS:           { seccion: 'ENTRADA', etiqueta: 'Ventas', unico: true },
  OTRO_INGRESO:     { seccion: 'ENTRADA', etiqueta: 'Otros ingresos' },
  TRANSFERENCIA:    { seccion: 'SALIDA',  etiqueta: 'Transferencias' },
  VACIOS_PAGADOS:   { seccion: 'SALIDA',  etiqueta: 'Vacíos pagados', unico: true },
  VALES_DIA:        { seccion: 'SALIDA',  etiqueta: 'Vales del día', unico: true },
  VALES_ANTERIORES: { seccion: 'SALIDA',  etiqueta: 'Vales días anteriores', unico: true },
  GASTO:            { seccion: 'SALIDA',  etiqueta: 'Gastos' },
  PAGO_INTERNO:     { seccion: 'SALIDA',  etiqueta: 'Pagos internos' },
  SUELDO:           { seccion: 'SALIDA',  etiqueta: 'Sueldos' },
  PISO:             { seccion: 'SALIDA',  etiqueta: 'Piso', unico: true },
  RETIRO:           { seccion: 'RETIRO',  etiqueta: 'Retiros' }
};

// «OTROS PUESTOS»: transferencia que entra a la caja pero NO va a Facturación (es de otro puesto).
var BANCO_OTROS_PUESTOS = 'OTROS PUESTOS';
var OBS_DESDE_CAJA = 'Cargada desde Caja Diaria';
var BANCOS_CAJA = ['Santander', 'Mercado Pago', 'Macro', BANCO_OTROS_PUESTOS];

const CajaLineasRepository = {
  ENCABEZADOS: ['ID', 'CAJA_ID', 'SECCION', 'CONCEPTO', 'NOMBRE', 'BANCO', 'MONTO',
                'TRANSFERENCIA_ID', 'TRANSF_PROPIA', 'USUARIO', 'TIMESTAMP', 'TOKEN'],

  getHoja: function() {
    const ss = getSpreadsheet();
    let hoja = ss.getSheetByName(CONFIG.HOJAS.CAJA_DIARIA_LINEAS);
    if (!hoja) {
      hoja = ss.insertSheet(CONFIG.HOJAS.CAJA_DIARIA_LINEAS);
      hoja.appendRow(this.ENCABEZADOS);
      hoja.getRange(1, 1, 1, this.ENCABEZADOS.length).setFontWeight('bold').setBackground('#2E7D32').setFontColor('#FFFFFF');
      hoja.setFrozenRows(1);
    }
    return hoja;
  },

  _todas: function() {
    const hoja = this.getHoja();
    const ultima = hoja.getLastRow();
    if (ultima < 2) return [];
    return hoja.getRange(2, 1, ultima - 1, this.ENCABEZADOS.length).getValues().map(function(f, i) {
      return {
        fila: i + 2,
        id: Number(f[0]) || 0,
        cajaId: Number(f[1]) || 0,
        seccion: String(f[2] || ''),
        concepto: String(f[3] || ''),
        nombre: String(f[4] || ''),
        banco: String(f[5] || ''),
        monto: Number(f[6]) || 0,
        transferenciaId: f[7] === '' || f[7] === null ? null : Number(f[7]),
        transfPropia: String(f[8] || '') === 'SI',
        token: String(f[11] || '')
      };
    }).filter(function(l) { return l.id > 0; });
  },

  obtenerPorCaja: function(cajaId) {
    return this._todas().filter(function(l) { return l.cajaId === Number(cajaId); });
  },

  _siguienteId: function() {
    return this._todas().reduce(function(m, l) { return Math.max(m, l.id); }, 0) + 1;
  },

  agregar: function(cajaId, l) {
    const id = this._siguienteId();
    const hoja = this.getHoja();
    // Hojas creadas antes de existir la columna TOKEN
    if (hoja.getLastColumn() < this.ENCABEZADOS.length) hoja.getRange(1, this.ENCABEZADOS.length).setValue('TOKEN');
    hoja.appendRow([id, Number(cajaId), l.seccion, l.concepto, l.nombre || '', l.banco || '', l.monto,
      l.transferenciaId === null || l.transferenciaId === undefined ? '' : l.transferenciaId,
      l.transfPropia ? 'SI' : '', Session.getActiveUser().getEmail(), new Date(), l.token || '']);
    return id;
  },

  actualizar: function(fila, l) {
    this.getHoja().getRange(fila, 5, 1, 5).setValues([[l.nombre || '', l.banco || '', l.monto,
      l.transferenciaId === null || l.transferenciaId === undefined ? '' : l.transferenciaId,
      l.transfPropia ? 'SI' : '']]);
  },

  eliminar: function(fila) {
    this.getHoja().deleteRow(fila);
  }
};

const CajaHojaService = {
  /** ¿Esta caja se muestra con el formato de la hoja? */
  esHoja: function(caja, lineas, movManuales) {
    if (caja.formato === 'HOJA' || lineas.length > 0) return true;
    // Caja abierta sin movimientos del formato anterior: se pasa al nuevo sin perder nada
    return caja.estado === CONFIG.ESTADOS_CAJA.ABIERTA && movManuales.length === 0;
  },

  /**
   * Resumen con la lógica de la hoja.
   * @returns {Object} totales por concepto, entradas, salidas, esperado, retiros, diferencia
   */
  resumen: function(caja, lineas, automaticos) {
    const porConcepto = {};
    Object.keys(CONCEPTOS_CAJA).forEach(function(k) { porConcepto[k] = 0; });
    lineas.forEach(function(l) { porConcepto[l.concepto] = sumaFinanciera(porConcepto[l.concepto] || 0, l.monto); });
    const suma = function(seccion) {
      return lineas.filter(function(l) { return l.seccion === seccion; })
                   .reduce(function(s, l) { return sumaFinanciera(s, l.monto); }, 0);
    };
    const cajaInicial = Number(caja.cajaInicial) || 0;
    const cajaSiguiente = Number(caja.cajaSiguiente) || 0;
    const entradas = sumaFinanciera(sumaFinanciera(cajaInicial, automaticos.totalPagos), suma('ENTRADA'));
    const salidas = sumaFinanciera(sumaFinanciera(automaticos.totalFiados, suma('SALIDA')), cajaSiguiente);
    const esperado = restaFinanciera(entradas, salidas);
    const retiros = suma('RETIRO');
    const diferencia = restaFinanciera(retiros, esperado);
    return {
      formato: 'HOJA',
      cajaInicial: cajaInicial,
      cajaSiguiente: cajaSiguiente,
      totalPagos: automaticos.totalPagos,
      totalFiados: automaticos.totalFiados,
      porConcepto: porConcepto,
      entradas: entradas,
      salidas: salidas,
      esperado: esperado,
      retiros: retiros,
      diferencia: diferencia,
      hayDiferencia: Math.abs(diferencia) >= 1
    };
  },

  /** Caja completa para la pantalla: datos, líneas, automáticos y resumen. */
  hidratar: function(caja) {
    const automaticos = CajaDiariaService.calcularAutomaticos(caja.fecha);
    const movManuales = CajaMovManualRepository.obtenerPorCaja(caja.id);
    const lineas = CajaLineasRepository.obtenerPorCaja(caja.id);
    if (this.esHoja(caja, lineas, movManuales)) {
      return Object.assign({}, caja, {
        formato: 'HOJA',
        lineas: lineas.map(function(l) {
          return { id: l.id, seccion: l.seccion, concepto: l.concepto, nombre: l.nombre, banco: l.banco,
                   monto: l.monto, transferenciaId: l.transferenciaId, token: l.token };
        }),
        automaticos: automaticos,
        resumen: this.resumen(caja, lineas, automaticos),
        cajaInicialEditable: true
      });
    }
    return Object.assign({}, caja, {
      formato: 'ANTERIOR',
      movManuales: movManuales,
      automaticos: automaticos,
      resumen: CajaDiariaService.calcularResumen(caja, movManuales, automaticos),
      cajaInicialEditable: CajaDiariaService.cajaInicialEditable()
    });
  },

  /** Valida y normaliza una línea que llega de la pantalla. Lanza Error con un mensaje claro. */
  validar: function(l) {
    const d = l || {};
    const def = CONCEPTOS_CAJA[String(d.concepto || '')];
    if (!def) throw new Error('Concepto desconocido.');
    const monto = Number(d.monto);
    if (!isFinite(monto) || monto < 0 || monto > 1e10) throw new Error('El monto no es válido.');
    const nombre = String(d.nombre || '').trim().replace(/\s+/g, ' ').slice(0, 100);
    const banco = String(d.banco || '').trim();
    if (d.concepto === 'TRANSFERENCIA') {
      if (!nombre) throw new Error('Indicá el cliente de la transferencia.');
      if (BANCOS_CAJA.indexOf(banco) === -1) throw new Error('Elegí el banco de la transferencia.');
      if (!(monto > 0)) throw new Error('El importe de la transferencia debe ser mayor que cero.');
    } else if (!def.unico && !(monto > 0) && !nombre) {
      throw new Error('Completá el nombre o el monto.');
    }
    return { concepto: d.concepto, seccion: def.seccion, unico: !!def.unico,
             nombre: d.concepto === 'TRANSFERENCIA' ? nombre.toUpperCase() : nombre,
             banco: d.concepto === 'TRANSFERENCIA' ? banco : '', monto: Math.round(monto * 100) / 100 };
  },

  /**
   * Busca una transferencia ya cargada con la misma fecha, cliente y monto.
   * Se saltean las que ya están enlazadas a otra línea de la caja: si hay dos líneas
   * iguales es porque fueron dos transferencias, y Facturación tiene que tener las dos.
   */
  _transferenciaExistente: function(fecha, cliente, monto, excluirIds) {
    const clave = normalizarString(cliente);
    return TransferenciasRepository.obtenerPorFecha(fecha).filter(function(t) {
      return (excluirIds || []).indexOf(Number(t.id)) === -1 && normalizarString(String(t.cliente || '')) === clave &&
             Math.abs((Number(t.monto) || 0) - monto) < 0.5;
    })[0] || null;
  },

  /**
   * Refleja una línea de transferencia en Facturación.
   * Devuelve { transferenciaId, transfPropia } para guardar en la línea.
   * Con banco «OTROS PUESTOS» no se crea nada en Facturación.
   */
  sincronizarTransferencia: function(caja, l, anterior, idsDeOtrasLineas) {
    // OTROS PUESTOS: solo vive en la caja. Si antes estaba en Facturación por esta línea, se quita de allí
    // (si la creó la caja y no está facturada); si era una que ya existía, solo se desenlaza.
    if (l.banco === BANCO_OTROS_PUESTOS) {
      if (anterior && anterior.transferenciaId) this.quitarTransferencia(anterior);
      return { transferenciaId: null, transfPropia: false };
    }
    // Edición de una transferencia que creó la caja: se actualiza (si no está facturada)
    if (anterior && anterior.transferenciaId && anterior.transfPropia) {
      const t = TransferenciasRepository.buscarPorId(anterior.transferenciaId);
      if (t) {
        if (t.facturada) throw new Error('Esa transferencia ya está facturada: no se puede cambiar desde la caja.');
        TransferenciasRepository.actualizar(t.id, { cliente: l.nombre, banco: l.banco, monto: l.monto, fecha: caja.fecha });
        return { transferenciaId: t.id, transfPropia: true };
      }
    }
    // Ya estaba cargada (por ejemplo, desde Escanear): se enlaza, no se duplica
    const existente = this._transferenciaExistente(caja.fecha, l.nombre, l.monto, idsDeOtrasLineas);
    // Si la había creado la caja y quedó suelta (corte a mitad del guardado), vuelve a ser suya
    if (existente) return { transferenciaId: existente.id, transfPropia: String(existente.obs || '').indexOf(OBS_DESDE_CAJA) !== -1 };
    const r = TransferenciasRepository.agregarMultiples([{ fecha: caja.fecha, cliente: l.nombre, monto: l.monto, banco: l.banco,
                                                          obs: OBS_DESDE_CAJA }]);
    if (r.errores && r.errores.length) throw new Error('No se pudo registrar en Facturación: ' + r.errores[0].error);
    return { transferenciaId: r.exitosos[0].id, transfPropia: true };
  },

  /** Al borrar una línea de transferencia creada por la caja, se borra en Facturación (si no está facturada). */
  quitarTransferencia: function(linea) {
    if (!linea.transferenciaId || !linea.transfPropia) return;
    const t = TransferenciasRepository.buscarPorId(linea.transferenciaId);
    if (!t) return;
    if (t.facturada) throw new Error('Esa transferencia ya está facturada: no se puede borrar desde la caja.');
    TransferenciasRepository.eliminar(t.id);
  }
};

function _cajaAbiertaOError(cajaId) {
  const caja = CajaDiariaRepository.obtenerPorId(Number(cajaId));
  if (!caja) throw new Error('Caja no encontrada.');
  if (caja.estado !== CONFIG.ESTADOS_CAJA.ABIERTA) throw new Error('La caja está cerrada: reabrila para modificarla.');
  return caja;
}

/**
 * Alta o edición de una línea, SIN candado ni recálculo: quien la llama ya tiene ambos.
 *
 * Un alta puede traer `token` (identificador único que pone la pantalla). Si ya existe una
 * línea con ese token no se crea otra: así un doble Enter o un reintento por corte de
 * conexión nunca duplica la línea ni su transferencia en Facturación.
 */
function _cajaGuardarLinea(caja, linea) {
  const l = CajaHojaService.validar(linea);
  const lineas = CajaLineasRepository.obtenerPorCaja(caja.id);
  const token = String((linea && linea.token) || '').slice(0, 60);
  let anterior = null;
  if (linea && linea.id) {
    anterior = lineas.filter(function(x) { return x.id === Number(linea.id); })[0] || null;
    if (!anterior) throw new Error('Esa línea ya no existe.');
    if (anterior.concepto !== l.concepto) throw new Error('No se puede cambiar el concepto de una línea.');
  } else if (l.unico) {
    anterior = lineas.filter(function(x) { return x.concepto === l.concepto; })[0] || null;
  } else if (token && lineas.some(function(x) { return x.token === token; })) {
    return; // ya se había guardado: es una repetición del mismo pedido
  }

  if (l.unico && !(l.monto > 0)) {
    if (anterior) CajaLineasRepository.eliminar(anterior.fila);
  } else {
    let enlace = { transferenciaId: null, transfPropia: false };
    if (l.concepto === 'TRANSFERENCIA') {
      const deOtras = lineas.filter(function(x) { return x.transferenciaId && !(anterior && x.id === anterior.id); })
                            .map(function(x) { return x.transferenciaId; });
      enlace = CajaHojaService.sincronizarTransferencia(caja, l, anterior, deOtras);
    }
    const datos = Object.assign({}, l, enlace, { token: l.unico ? '' : token });
    if (anterior) CajaLineasRepository.actualizar(anterior.fila, datos);
    else CajaLineasRepository.agregar(caja.id, datos);
  }
  if (caja.formato !== 'HOJA') {
    CajaDiariaRepository.actualizarFila(caja.id, { [CONFIG.COLS_CAJA_DIARIA.FORMATO]: 'HOJA' });
    caja.formato = 'HOJA';
  }
}

function _cajaQuitarLinea(linea) {
  if (linea.concepto === 'TRANSFERENCIA') CajaHojaService.quitarTransferencia(linea);
  CajaLineasRepository.eliminar(linea.fila);
}

/**
 * Guarda una línea de la caja (alta o edición). Para conceptos de un solo monto
 * (ventas, piso, vales, vacíos pagados) reemplaza el valor; en 0 lo quita.
 *
 * @param {number} cajaId
 * @param {{id?: number, token?: string, concepto: string, nombre?: string, banco?: string, monto: number}} linea
 * @returns {{success: boolean, caja?: Object, error?: string}}
 */
function cajaLineaGuardar(cajaId, linea) {
  const lock = LockService.getScriptLock();
  let tengo = false;
  try {
    tengo = lock.tryLock(15000);
    if (!tengo) return { success: false, error: 'El sistema está ocupado. Probá de nuevo en unos segundos.' };
    const caja = _cajaAbiertaOError(cajaId);
    _cajaGuardarLinea(caja, linea);
    SpreadsheetApp.flush();
    return { success: true, caja: CajaHojaService.hidratar(CajaDiariaRepository.obtenerPorId(caja.id)) };
  } catch (error) {
    return { success: false, error: error.message };
  } finally {
    if (tengo) lock.releaseLock();
  }
}

/** Quita una línea de la caja (y su transferencia en Facturación, si la creó la caja y no está facturada). */
function cajaLineaEliminar(cajaId, lineaId) {
  const lock = LockService.getScriptLock();
  let tengo = false;
  try {
    tengo = lock.tryLock(15000);
    if (!tengo) return { success: false, error: 'El sistema está ocupado. Probá de nuevo en unos segundos.' };
    const caja = _cajaAbiertaOError(cajaId);
    const linea = CajaLineasRepository.obtenerPorCaja(caja.id).filter(function(x) { return x.id === Number(lineaId); })[0];
    if (!linea) throw new Error('Esa línea ya no existe.');
    _cajaQuitarLinea(linea);
    SpreadsheetApp.flush();
    return { success: true, caja: CajaHojaService.hidratar(CajaDiariaRepository.obtenerPorId(caja.id)) };
  } catch (error) {
    return { success: false, error: error.message };
  } finally {
    if (tengo) lock.releaseLock();
  }
}

/**
 * Guarda en UNA llamada varias cargas de la caja, en orden (la pantalla las acumula y las
 * manda en segundo plano). El candado se toma una vez y la caja se recalcula una sola vez.
 *
 * Cada carga tiene su propio resultado: si una falla, las demás se guardan igual.
 * Repetir la misma llamada es seguro (altas por token, edición y borrado idempotentes).
 *
 * @param {number} cajaId
 * @param {Array<{token: string, fn: string, dato: *, linea?: Object}>} ops
 * @returns {{success: boolean, ocupado?: boolean, resultados?: Array<{token: string, ok: boolean, error?: string}>, caja?: Object, error?: string}}
 */
function cajaProcesarCola(cajaId, ops) {
  const lock = LockService.getScriptLock();
  let tengo = false;
  try {
    tengo = lock.tryLock(15000);
    if (!tengo) return { success: false, ocupado: true, error: 'El sistema está ocupado.' };
    const C = CONFIG.COLS_CAJA_DIARIA;
    let caja = null, errorCaja = '';
    try { caja = _cajaAbiertaOError(cajaId); } catch (e) { errorCaja = e.message; }

    const monto = function(v) {
      const m = Number(v);
      if (!isFinite(m) || m < 0 || m > 1e10) throw new Error('El monto no es válido.');
      return Math.round(m * 100) / 100;
    };
    const resultados = (Array.isArray(ops) ? ops : []).slice(0, 50).map(function(op) {
      try {
        if (!caja) throw new Error(errorCaja);
        switch (op.fn) {
          case 'cajaLineaGuardar':
            _cajaGuardarLinea(caja, Object.assign({}, op.dato, { token: op.token }));
            break;
          case 'cajaLineaEliminar': {
            const linea = CajaLineasRepository.obtenerPorCaja(caja.id).filter(function(x) { return x.id === Number(op.dato); })[0];
            // Los ID se reutilizan al borrar la última línea: se confirma que sea la misma
            const e = op.linea;
            const esLaMisma = linea && (!e || (linea.concepto === e.concepto && linea.nombre === e.nombre && Math.abs(linea.monto - Number(e.monto)) < 0.01));
            if (esLaMisma) _cajaQuitarLinea(linea);
            break;
          }
          case 'actualizarCajaInicial':
            CajaDiariaRepository.actualizarFila(caja.id, { [C.CAJA_INICIAL]: monto(op.dato) });
            break;
          case 'actualizarCajaSiguiente':
            CajaDiariaRepository.actualizarFila(caja.id, { [C.CAJA_SIGUIENTE]: monto(op.dato) });
            break;
          default:
            throw new Error('Operación desconocida.');
        }
        return { token: op.token, ok: true };
      } catch (error) {
        return { token: op && op.token, ok: false, error: error.message };
      }
    });
    SpreadsheetApp.flush();

    let hidratada = null;
    if (caja) {
      try {
        hidratada = CajaHojaService.hidratar(CajaDiariaRepository.obtenerPorId(caja.id));
      } catch (e) {
        Logger.log('cajaProcesarCola: guardado bien, pero falló el recálculo: ' + e.message);
      }
    }
    return { success: true, resultados: resultados, caja: hidratada };
  } catch (error) {
    return { success: false, error: error.message };
  } finally {
    if (tengo) lock.releaseLock();
  }
}

/** Caja para mañana (sale de la caja hoy y es la caja inicial del día siguiente). */
function actualizarCajaSiguiente(cajaId, monto) {
  try {
    const caja = _cajaAbiertaOError(cajaId);
    const m = Number(monto);
    if (!isFinite(m) || m < 0) return { success: false, error: 'El monto no es válido.' };
    CajaDiariaRepository.actualizarFila(caja.id, { [CONFIG.COLS_CAJA_DIARIA.CAJA_SIGUIENTE]: Math.round(m * 100) / 100 });
    return { success: true, caja: CajaHojaService.hidratar(CajaDiariaRepository.obtenerPorId(caja.id)) };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

/** Nombres usados antes por concepto (para sugerir: sueldos, pagos internos, retiros, gastos). */
function cajaNombresUsados() {
  try {
    const porConcepto = {};
    CajaLineasRepository._todas().forEach(function(l) {
      if (!l.nombre || l.concepto === 'TRANSFERENCIA') return;
      (porConcepto[l.concepto] = porConcepto[l.concepto] || {})[l.nombre] = true;
    });
    const res = {};
    Object.keys(porConcepto).forEach(function(k) { res[k] = Object.keys(porConcepto[k]).sort(); });
    return { success: true, nombres: res };
  } catch (error) {
    return { success: false, nombres: {}, error: error.message };
  }
}
