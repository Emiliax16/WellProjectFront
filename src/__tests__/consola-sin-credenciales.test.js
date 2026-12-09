// consola-sin-credenciales.test.js
//
// Issue #53: varios `catch` imprimían en la consola el error completo de axios.
// Ese objeto trae en `config` el header Authorization, con el token de la
// sesión, y el body enviado, que en el login incluye la contraseña. Ahora solo
// se imprimen el mensaje y el código HTTP.
//
// Se usa axios de verdad, con un adaptador que hace de servidor, para que el
// error tenga la misma forma que en el navegador.

import { inspect } from 'util';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { CookiesProvider } from 'react-cookie';
import Cookies from 'universal-cookie';
import axios, { AxiosError } from 'axios';
import apiClient from '../services';
import { AuthProvider } from '../context/AuthContext';
import Login from '../views/Login';
import { MENSAJE_SIN_CONEXION, resumenDeError } from '../utils/apiErrors';

const CLAVE = 'clave-que-no-debe-imprimirse';
const TOKEN = 'token-que-no-debe-imprimirse';
const PERFIL = { id: 7, client: { id: 3 } };
const METODOS_DE_CONSOLA = ['log', 'error', 'warn', 'info', 'debug'];

// Cada test define cómo responde el servidor: con datos o con 'red', que
// simula una petición sin respuesta.
let servidor;
const adaptador = async (config) => {
  const resultado = servidor(config);
  if (resultado === 'red') {
    // Es el error con que axios rechaza en el navegador cuando no hay respuesta.
    throw new AxiosError('Network Error', AxiosError.ERR_NETWORK, config, {});
  }
  return { data: resultado, status: 200, statusText: 'OK', headers: {}, config, request: {} };
};

const adaptadoresOriginales = { axios: axios.defaults.adapter, apiClient: apiClient.defaults.adapter };

// Todo lo que llegó a la consola, con los objetos expandidos como los mostraría
// el navegador.
const impreso = () => METODOS_DE_CONSOLA
  .flatMap((metodo) => console[metodo].mock.calls.flat())
  .map((argumento) => (typeof argumento === 'string' ? argumento : inspect(argumento, { depth: null })))
  .join('\n');

const montar = (contenido) => render(
  <CookiesProvider cookies={new Cookies()}>
    <MemoryRouter>
      <AuthProvider>{contenido}</AuthProvider>
    </MemoryRouter>
  </CookiesProvider>
);

const iniciarSesion = async () => {
  // `Input.js` no asocia la etiqueta al campo, así que se buscan por `name`.
  await userEvent.type(document.querySelector('input[name="email"]'), 'cliente@ejemplo.cl');
  await userEvent.type(document.querySelector('input[name="password"]'), CLAVE);
  await userEvent.click(screen.getByRole('button', { name: 'Iniciar' }));
};

const borrarCookie = () => {
  document.cookie = 'token=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
};

beforeEach(() => {
  METODOS_DE_CONSOLA.forEach((metodo) => jest.spyOn(console, metodo).mockImplementation(() => {}));
  axios.defaults.adapter = adaptador;
  apiClient.defaults.adapter = adaptador;
  borrarCookie();
});

afterEach(() => {
  METODOS_DE_CONSOLA.forEach((metodo) => console[metodo].mockRestore());
  axios.defaults.adapter = adaptadoresOriginales.axios;
  apiClient.defaults.adapter = adaptadoresOriginales.apiClient;
  borrarCookie();
});

describe('la consola no muestra credenciales (#53)', () => {
  it('ante un error de red en el login, no imprime la contraseña', async () => {
    servidor = () => 'red';
    montar(<Login />);

    await iniciarSesion();

    expect(await screen.findByText(MENSAJE_SIN_CONEXION)).toBeInTheDocument();
    expect(impreso()).toContain('Network Error');
    expect(impreso()).not.toContain(CLAVE);
  });

  it('si falla la carga del perfil tras el login, no imprime el token', async () => {
    servidor = (config) => (config.method === 'post' ? { token: TOKEN } : 'red');
    montar(<Login />);

    await iniciarSesion();

    expect(await screen.findByText('No se pudo cargar tu perfil. Intenta de nuevo.')).toBeInTheDocument();
    expect(impreso()).toContain('Network Error');
    expect(impreso()).not.toContain(TOKEN);
    expect(impreso()).not.toContain(CLAVE);
  });

  it('si falla la consulta del rol tras el login, no imprime el token', async () => {
    servidor = (config) => {
      if (config.method === 'post') return { token: TOKEN };
      return config.url === 'users/data' ? PERFIL : 'red';
    };
    montar(<Login />);

    await iniciarSesion();

    expect(await screen.findByText(MENSAJE_SIN_CONEXION)).toBeInTheDocument();
    expect(impreso()).toContain('Network Error');
    expect(impreso()).not.toContain(TOKEN);
    expect(impreso()).not.toContain(CLAVE);
  });

  it('si falla la restauración de la sesión, no imprime el token de la cookie', async () => {
    document.cookie = `token=${TOKEN}; path=/`;
    servidor = (config) => (config.url === 'users/data' ? PERFIL : 'red');
    montar(<div />);

    await waitFor(() => expect(impreso()).toContain('Network Error'));
    expect(impreso()).not.toContain(TOKEN);
  });
});

describe('resumenDeError', () => {
  it('conserva el mensaje y el código HTTP, sin la petición', () => {
    const config = { headers: { Authorization: `Bearer ${TOKEN}` }, data: JSON.stringify({ password: CLAVE }) };
    const error = new AxiosError('Request failed with status code 404', AxiosError.ERR_BAD_REQUEST, config, {}, { status: 404, data: {}, config });

    expect(resumenDeError(error)).toBe('Request failed with status code 404 (HTTP 404)');
  });

  it('resume los errores propios de la vista con su mensaje', () => {
    expect(resumenDeError(new Error('No hay reportes pendientes.'))).toBe('No hay reportes pendientes.');
  });
});
