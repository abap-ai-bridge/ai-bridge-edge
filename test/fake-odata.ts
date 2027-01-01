import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";

const v2 = `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="1.0" xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx" xmlns:sap="http://www.sap.com/Protocols/SAPData">
<edmx:DataServices><Schema Namespace="ZSTOCK" xmlns="http://schemas.microsoft.com/ado/2008/09/edm">
<EntityType Name="StockType"><Key><PropertyRef Name="Material"/><PropertyRef Name="Day"/></Key>
<Property Name="Material" Type="Edm.String" Nullable="false" MaxLength="18" sap:label="Material &amp; Variant"/>
<Property Name="Day" Type="Edm.DateTime" Nullable="false"/><Property Name="Quantity" Type="Edm.Decimal"/><Property Name="Plants" Type="ZSTOCK.Nested"/>
<NavigationProperty Name="to_Secret" Relationship="ZSTOCK.r" FromRole="a" ToRole="b"/></EntityType>
<ComplexType Name="Nested"><Property Name="Inner" Type="Edm.String"/></ComplexType>
<EntityContainer Name="C"><EntitySet Name="Stock" EntityType="ZSTOCK.StockType" sap:deletable="false"/></EntityContainer>
</Schema></edmx:DataServices></edmx:Edmx>`;
const v4 = `<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx"><edmx:DataServices>
<Schema Namespace="com.sap.orders" Alias="SAP__self" xmlns="http://docs.oasis-open.org/odata/ns/edm">
<EntityType Name="OrderType"><Key><PropertyRef Name="Id"/></Key><Property Name="Id" Type="Edm.Int32" Nullable="false"/>
<Property Name="Note" Type="Edm.String" MaxLength="10"/><Property Name="Amount" Type="Edm.Decimal"/></EntityType>
<EntityType Name="DraftType"><Key><PropertyRef Name="Id"/><PropertyRef Name="IsActiveEntity"/></Key><Property Name="Id" Type="Edm.Int32"/><Property Name="IsActiveEntity" Type="Edm.Boolean"/></EntityType>
<EntityType Name="OddType"><Key><PropertyRef Name="Id"/></Key><Property Name="Id" Type="Edm.Duration"/></EntityType>
<EntityContainer Name="C"><EntitySet Name="Odd" EntityType="com.sap.orders.OddType"/><EntitySet Name="Order" EntityType="SAP__self.OrderType"/><EntitySet Name="Draft" EntityType="com.sap.orders.DraftType"/></EntityContainer>
</Schema></edmx:DataServices></edmx:Edmx>`;

type Call = { method: string; url: string; headers: IncomingHttpHeaders; body: string };

/** Two OData services that check the CSRF token, the session and the ETag like SAP */
export async function fakeOData() {
  const calls: Call[] = [];
  const state = { metadata: 200, write: "" };
  const server: Server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { method = "", url = "", headers } = request;
    calls.push({ method, url, headers, body });
    const isV4 = url.startsWith("/v4");
    const json = (status: number, content: object, more: Record<string, string> = {}) =>
      response.writeHead(status, { "content-type": "application/json;odata.metadata=minimal", ...more }).end(JSON.stringify(content));
    const fail = (status: number, message: string) => json(status, { error: { code: "X", message: isV4 ? message : { lang: "en", value: message } } });
    const [path = ""] = url.split("?");
    if (path.endsWith("$metadata")) return response.writeHead(state.metadata, { "content-type": "application/xml" }).end(state.metadata === 200 ? (isV4 ? v4 : v2) : "<html>");
    if (headers["x-csrf-token"] === "Fetch") return json(200, {}, { "x-csrf-token": "T1", "set-cookie": "SAP_SESSIONID=s1; path=/; HttpOnly" });
    if (method === "GET") {
      if (url.includes("BAD")) return fail(400, "Invalid filter");
      if (isV4) return json(200, path.endsWith(")") ? { "@odata.context": "$metadata", "@odata.etag": 'W/"1"', Id: 7, Note: "a", Amount: "1.10" } : { value: [{ "@odata.etag": 'W/"1"', Id: 7, Note: "a", Amount: "12345678901234567.10" }] });
      const row = { __metadata: { uri: "https://internal", etag: 'W/"5"' }, Material: "M'1", Day: "/Date(1801353600000)/", Quantity: "3.000", to_Secret: { __deferred: {} } };
      return json(200, { d: path.endsWith(")") ? row : { results: [row] } });
    }
    if (headers["x-csrf-token"] !== "T1" || headers.cookie !== "SAP_SESSIONID=s1") return fail(403, "CSRF token validation failed");
    if (state.write === "html") return response.writeHead(500, { "content-type": "text/html" }).end("<html>SAP internals</html>");
    if (state.write === "empty") return response.writeHead(201, { "content-type": "application/json" }).end();
    if (state.write === "cut") return request.socket.destroy();
    if (method === "POST") return json(201, isV4 ? { Id: 8, Note: "n" } : { d: { Material: "M2" } });
    if (!headers["if-match"]) return fail(428, "precondition required");
    if (headers["if-match"] !== 'W/"1"') return fail(412, "precondition failed");
    return response.writeHead(204).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = () => { server.close(); server.closeAllConnections(); };
  return { calls, state, url, close, services: [
    { name: "stock", description: "Stock per day", url: new URL(`${url}/v2/stock?sap-client=001`) }, { name: "orders", description: "", url: new URL(`${url}/v4/orders/`) },
  ] };
}
