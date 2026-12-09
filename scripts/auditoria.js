#!/usr/bin/env node
// Auditoría de las dependencias de runtime, para el CI.
//
// Ejecuta `npm audit --omit=dev --json` y termina con código 1 si aparece un
// aviso de severidad alta o crítica que no tenga una excepción vigente en
// `auditoria-excepciones.json`. Reemplaza a `npm audit --audit-level=high`,
// que no permite aceptar un aviso puntual: cuando la única corrección exige
// una versión mayor (por ejemplo, react-router 7), el CI quedaba en rojo para
// todos los PR.
//
// Cada excepción tiene estos campos, todos obligatorios:
// - ghsa: el identificador del aviso, por ejemplo GHSA-x8j4-g9rr-8j87.
// - paquete: el paquete al que aplica, tal como lo nombra npm audit.
// - motivo: por qué el aviso no se puede explotar en este proyecto. Debe
//   apoyarse en el código revisado, no en la severidad.
// - revisarAntesDe: fecha AAAA-MM-DD. Desde ese día la excepción deja de
//   valer y el CI vuelve a fallar, para obligar a revisarla de nuevo.
//
// Si una excepción ya no corresponde a ningún aviso, el script lo advierte
// para que se borre del archivo, pero no falla.
//
// Uso: node scripts/auditoria.js

'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ARCHIVO_EXCEPCIONES = path.join(__dirname, '..', 'auditoria-excepciones.json');
const NOMBRE_ARCHIVO = path.basename(ARCHIVO_EXCEPCIONES);
const SEVERIDADES_QUE_FALLAN = ['high', 'critical'];
const CAMPOS = ['ghsa', 'paquete', 'motivo', 'revisarAntesDe'];
const PATRON_GHSA = /GHSA(?:-[23456789cfghjmpqrvwx]{4}){3}/;
const EN_GITHUB_ACTIONS = process.env.GITHUB_ACTIONS === 'true';

class ErrorDeAuditoria extends Error {}

const esFechaValida = (texto) => {
  if (typeof texto !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(texto)) return false;
  const fecha = new Date(`${texto}T00:00:00Z`);
  return !Number.isNaN(fecha.getTime()) && fecha.toISOString().slice(0, 10) === texto;
};

const leerExcepciones = () => {
  let excepciones;
  try {
    excepciones = JSON.parse(fs.readFileSync(ARCHIVO_EXCEPCIONES, 'utf8'));
  } catch (error) {
    throw new ErrorDeAuditoria(`No se pudo leer ${NOMBRE_ARCHIVO}: ${error.message}`);
  }
  if (!Array.isArray(excepciones)) {
    throw new ErrorDeAuditoria(`${NOMBRE_ARCHIVO} debe contener una lista de excepciones.`);
  }

  const problemas = [];
  const vistas = new Set();
  excepciones.forEach((excepcion, indice) => {
    const donde = `Excepción ${indice + 1}`;
    if (excepcion === null || typeof excepcion !== 'object' || Array.isArray(excepcion)) {
      problemas.push(`${donde}: debe ser un objeto.`);
      return;
    }
    const sobrantes = Object.keys(excepcion).filter((campo) => !CAMPOS.includes(campo));
    if (sobrantes.length > 0) problemas.push(`${donde}: campos desconocidos: ${sobrantes.join(', ')}.`);
    if (typeof excepcion.ghsa !== 'string' || !new RegExp(`^${PATRON_GHSA.source}$`).test(excepcion.ghsa)) {
      problemas.push(`${donde}: "ghsa" debe ser un identificador como GHSA-xxxx-xxxx-xxxx.`);
    } else if (vistas.has(excepcion.ghsa)) {
      problemas.push(`${donde}: ${excepcion.ghsa} está repetido.`);
    } else {
      vistas.add(excepcion.ghsa);
    }
    ['paquete', 'motivo'].forEach((campo) => {
      if (typeof excepcion[campo] !== 'string' || excepcion[campo].trim() === '') {
        problemas.push(`${donde}: falta "${campo}".`);
      }
    });
    if (!esFechaValida(excepcion.revisarAntesDe)) {
      problemas.push(`${donde}: "revisarAntesDe" debe ser una fecha AAAA-MM-DD.`);
    }
  });
  if (problemas.length > 0) {
    throw new ErrorDeAuditoria(`${NOMBRE_ARCHIVO} no es válido:\n  ${problemas.join('\n  ')}`);
  }
  return excepciones;
};

const ejecutarNpmAudit = () => {
  // npm audit termina con código 1 cuando encuentra avisos de cualquier
  // severidad, así que el resultado se decide leyendo el JSON.
  const resultado = spawnSync('npm', ['audit', '--omit=dev', '--json'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    shell: process.platform === 'win32',
  });
  if (resultado.error) {
    throw new ErrorDeAuditoria(`No se pudo ejecutar npm audit: ${resultado.error.message}`);
  }
  let reporte;
  try {
    reporte = JSON.parse(resultado.stdout);
  } catch (error) {
    throw new ErrorDeAuditoria(
      `npm audit no devolvió un JSON válido (código ${resultado.status}).\n${resultado.stderr || resultado.stdout}`
    );
  }
  if (reporte.error) {
    // Si no llega al registro, `npm audit --json` termina con código 0 y deja
    // el motivo en `message`; tratarlo como éxito dejaría pasar cualquier aviso.
    const { code, summary, detail } = reporte.error;
    const motivo = [reporte.message, summary, detail].filter(Boolean).join('\n') || JSON.stringify(reporte.error);
    throw new ErrorDeAuditoria(`npm audit no pudo completar la revisión${code ? ` (${code})` : ''}: ${motivo}`);
  }
  if (reporte.auditReportVersion !== 2 || typeof reporte.vulnerabilities !== 'object' || reporte.vulnerabilities === null) {
    throw new ErrorDeAuditoria(
      `El formato del reporte de npm audit cambió (auditReportVersion ${reporte.auditReportVersion}); hay que actualizar este script.`
    );
  }
  return reporte;
};

// Cada paquete vulnerable lista en `via` sus propios avisos (objetos) y los
// paquetes por los que hereda otros (textos). Basta con recorrer los objetos,
// porque cada aviso aparece como objeto en el paquete al que corresponde.
const avisosDelReporte = (reporte) => {
  const avisos = new Map();
  Object.values(reporte.vulnerabilities).forEach((vulnerabilidad) => {
    (vulnerabilidad.via || []).forEach((via) => {
      if (via === null || typeof via !== 'object') return;
      const ghsa = (String(via.url || '').match(PATRON_GHSA) || [])[0];
      const id = ghsa || `aviso npm ${via.source}`;
      const clave = `${id}|${via.name}`;
      if (!avisos.has(clave)) {
        avisos.set(clave, {
          id,
          ghsa,
          paquete: via.name,
          severidad: via.severity,
          titulo: via.title,
          url: via.url,
          rango: via.range,
        });
      }
    });
  });
  return [...avisos.values()];
};

// En GitHub Actions la advertencia se emite como anotación, que aparece en el
// resumen del PR: una línea más en el log de un job verde no la vería nadie.
const advertir = (mensaje) => {
  if (EN_GITHUB_ACTIONS) {
    console.log(`::warning::${mensaje.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}`);
  } else {
    console.warn(`AVISO: ${mensaje}`);
  }
};

const main = () => {
  const excepciones = leerExcepciones();
  const reporte = ejecutarNpmAudit();
  const avisos = avisosDelReporte(reporte);
  const hoy = new Date().toISOString().slice(0, 10);

  console.log('Auditoría de dependencias de runtime (npm audit --omit=dev)');
  const fallas = [];
  if (avisos.length === 0) console.log('Sin avisos.');
  avisos.forEach((aviso) => {
    const excepcion = excepciones.find((e) => e.ghsa === aviso.ghsa && e.paquete === aviso.paquete);
    const bloquea = SEVERIDADES_QUE_FALLAN.includes(aviso.severidad);
    let estado;
    if (!bloquea) {
      estado = 'no bloquea por su severidad';
      if (excepcion) estado += `; su excepción vence el ${excepcion.revisarAntesDe}`;
    } else if (!excepcion) {
      estado = 'FALLA: sin excepción';
      fallas.push({ aviso, problema: `No tiene excepción en ${NOMBRE_ARCHIVO}.` });
    } else if (hoy >= excepcion.revisarAntesDe) {
      estado = `FALLA: la excepción venció el ${excepcion.revisarAntesDe}`;
      fallas.push({ aviso, problema: `La excepción venció el ${excepcion.revisarAntesDe}: hay que revisarla de nuevo.` });
    } else {
      estado = `tolerado; su excepción vence el ${excepcion.revisarAntesDe}`;
    }
    console.log(`  [${aviso.severidad}] ${aviso.id} (${aviso.paquete} ${aviso.rango}): ${aviso.titulo}`);
    console.log(`      ${estado}`);
  });

  const obsoletas = excepciones.filter(
    (e) => !avisos.some((aviso) => aviso.ghsa === e.ghsa && aviso.paquete === e.paquete)
  );
  obsoletas.forEach((e) => advertir(
    `La excepción ${e.ghsa} (${e.paquete}) ya no corresponde a ningún aviso de npm audit. Bórrala de ${NOMBRE_ARCHIVO}.`
  ));

  if (fallas.length > 0) {
    const detalle = fallas
      .map(({ aviso, problema }) => `- ${aviso.id} (${aviso.paquete}, ${aviso.severidad}): ${aviso.titulo}\n  ${aviso.url}\n  ${problema}`)
      .join('\n');
    const mensaje = `Hay avisos de severidad alta o crítica sin una excepción vigente:\n${detalle}\n\n`
      + 'Lo normal es actualizar la dependencia. Solo si se verificó en el código que el aviso no se puede explotar '
      + `en este proyecto, se agrega o renueva su excepción en ${NOMBRE_ARCHIVO} con el motivo y una fecha de revisión.`;
    console.error(`\nERROR: ${mensaje}`);
    return 1;
  }
  console.log('\nNo hay avisos altos ni críticos sin excepción vigente.');
  return 0;
};

try {
  process.exitCode = main();
} catch (error) {
  if (!(error instanceof ErrorDeAuditoria)) throw error;
  console.error(`ERROR: ${error.message}`);
  process.exitCode = 1;
}
