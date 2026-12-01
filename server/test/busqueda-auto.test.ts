import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { prospeccionBusquedas, prospectos } from "../src/db/schema.js";
import { busquedaAutomatica, proximasConsultas, rastreadorDePrueba } from "../src/lib/buscador.js";
import { revisarSalud } from "../src/lib/salud.js";
import { auth, carteroDePrueba, crearApp, type TestApp } from "./helpers.js";

let app: TestApp;
let cerrar: () => Promise<void>;
let panel = "";
const correo = carteroDePrueba();
const ADMIN = { email: "duenio@prexacode.com.ar", password: "clave-del-panel-2026" };
beforeAll(async () => {
  ({ app, cerrar } = await crearApp({ rastreador: rastreadorDePrueba(), cartero: correo.cartero, adminInicial: ADMIN }));
  panel = (await app.inject({ method: "POST", url: "/api/admin/login", payload: ADMIN })).json().token;
});
afterAll(() => cerrar());

const api = (method: "GET" | "POST" | "PUT", url: string, payload?: object) => app.inject({ method, url: `/api/plataforma/prospeccion${url}`, headers: auth(panel), ...(payload ? { payload } : {}) });
// Un martes al mediodía de Argentina
const MEDIODIA = new Date("2026-12-01T15:00:00Z");
const masTarde = (horas: number, desde = MEDIODIA) => new Date(desde.getTime() + horas * 3600_000);

describe("búsqueda automática de contactos", () => {
  it("arma las próximas combinaciones rubro × zona, zona por zona, sin repetir las ya buscadas", () => {
    const auto = { rubros: ["dentista", "Ortodoncia "], zonas: ["Pilar", "Escobar", "pilar"] };
    expect(proximasConsultas(auto, ["DENTISTA en  pilar"])).toEqual({ proximas: ["Ortodoncia en Pilar", "dentista en Escobar", "Ortodoncia en Escobar"], quedan: 3 });
    expect(proximasConsultas(auto, [], 2).proximas).toEqual(["dentista en Pilar", "Ortodoncia en Pilar"]);
  });

  it("cuando a una campaña le quedan pocos por escribir busca sola, una vez por día, avisa por email y respeta los topes", async () => {
    const plantillas = (await api("GET", "/plantillas")).json();
    const id = (await api("POST", "/campanas", { nombre: "Dentistas", producto: "dental", pasos: plantillas.dental })).json().id;

    // Sin configurar no hace nada, y el control diario avisa que se quedó sin contactos
    expect(await busquedaAutomatica(app, MEDIODIA)).toEqual([]);
    expect((await revisarSalud(app, { ahora: MEDIODIA })).map((p) => p.que)).toContain("A la campaña «Dentistas» no le quedan contactos nuevos");

    // Se configura desde el panel
    expect((await api("PUT", `/campanas/${id}/busqueda-auto`, { activa: true, rubros: [], zonas: ["Pilar"] })).statusCode).toBe(400);
    const zonas = Array.from({ length: 12 }, (_, i) => `Zona ${String.fromCharCode(65 + i)}`);
    const r = await api("PUT", `/campanas/${id}/busqueda-auto`, { activa: true, rubros: ["dentista"], zonas });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().quedan).toBe(12);
    const enPanel = (await api("GET", "/campanas")).json().find((c: { id: string }) => c.id === id);
    expect(enPanel.busquedaAuto).toMatchObject({ activa: true, rubros: ["dentista"], quedan: 12, minimo: 40 });
    // Con la automática activa y zonas por buscar, el control diario no molesta
    expect((await revisarSalud(app, { ahora: MEDIODIA })).map((p) => p.que)).not.toContain("A la campaña «Dentistas» no le quedan contactos nuevos");

    // De noche no busca
    expect(await busquedaAutomatica(app, new Date("2026-12-01T03:00:00Z"))).toEqual([]);

    // Al mediodía busca las primeras 10 combinaciones y avisa
    const [hecha] = await busquedaAutomatica(app, MEDIODIA);
    expect(hecha).toMatchObject({ campana: "Dentistas", estado: "Terminada", nuevos: 20, quedan: 2 });
    expect(hecha!.consultas).toEqual(zonas.slice(0, 10).map((z) => `dentista en ${z}`));
    const aviso = correo.enviados.find((e) => e.mensaje.para === ADMIN.email && e.mensaje.asunto.includes("búsqueda automática"));
    expect(aviso?.mensaje.asunto).toBe("Prospección: 20 contactos nuevos (búsqueda automática)");
    expect(aviso?.mensaje.texto).toContain("Quedan 2 combinaciones");

    // Ya tiene 20 por escribir (menos de 40), pero hoy ya buscó: espera a mañana
    expect(await busquedaAutomatica(app, masTarde(3))).toEqual([]);

    // Al día siguiente busca las 2 zonas que faltan
    const [segunda] = await busquedaAutomatica(app, masTarde(24));
    expect(segunda).toMatchObject({ nuevos: 4, quedan: 0 });
    expect(segunda!.consultas).toEqual(["dentista en Zona K", "dentista en Zona L"]);

    // Con 40 o más por escribir no busca
    await app.db.insert(prospectos).values(Array.from({ length: 20 }, (_, i) => ({ campanaId: id, email: `extra${i}@dentistas.test`, token: `tok-auto-${i}` })));
    await api("PUT", `/campanas/${id}/busqueda-auto`, { activa: true, rubros: ["dentista", "ortodoncia"], zonas });
    expect(await busquedaAutomatica(app, masTarde(48))).toEqual([]);

    // Se escribió a todos: busca otra vez con el rubro nuevo
    await app.db.update(prospectos).set({ estado: "Terminado" }).where(eq(prospectos.campanaId, id));
    const [tercera] = await busquedaAutomatica(app, masTarde(48));
    expect(tercera!.consultas[0]).toBe("ortodoncia en Zona A");

    // El tope diario de Google (60 pedidos): con lo gastado hoy no entra otra búsqueda de 30
    await app.db.update(prospeccionBusquedas).set({ pedidos: 40 }).where(eq(prospeccionBusquedas.consultas, tercera!.consultas));
    const otra = (await api("POST", "/campanas", { nombre: "Más dentistas", producto: "dental", pasos: plantillas.dental })).json().id;
    await api("PUT", `/campanas/${otra}/busqueda-auto`, { activa: true, rubros: ["odontólogo"], zonas: ["Moreno"] });
    expect(await busquedaAutomatica(app, masTarde(50))).toEqual([]);
    // Al otro día sí
    expect((await busquedaAutomatica(app, masTarde(72))).map((h) => h.campana)).toContain("Más dentistas");

    // Apagada no busca, y si se acabaron las zonas el control diario pide cargar más
    await api("PUT", `/campanas/${otra}/busqueda-auto`, { activa: false, rubros: ["odontólogo"], zonas: ["Moreno"] });
    await app.db.update(prospectos).set({ estado: "Terminado" });
    expect((await busquedaAutomatica(app, masTarde(96))).map((h) => h.campana)).not.toContain("Más dentistas");
    await api("PUT", `/campanas/${otra}/busqueda-auto`, { activa: true, rubros: ["odontólogo"], zonas: ["Moreno"] });
    const salud = await revisarSalud(app, { ahora: masTarde(96) });
    expect(salud.find((p) => p.que === "A la campaña «Más dentistas» no le quedan contactos nuevos")?.detalle).toContain("cargá zonas o rubros nuevos");
  });
});
