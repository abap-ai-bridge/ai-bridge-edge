import { SaxesParser } from "saxes";

export type Property = { name: string; type: string; nullable: boolean; maxLength?: number; label?: string };
export type Entity = { name: string; keys: string[]; properties: Property[]; creatable: boolean; updatable: boolean; deletable: boolean };
export type Metadata = { version: 2 | 4; entities: Entity[] };

/** Reads the entity sets with their simple properties. Structures, lists and navigation stay out. */
export function readMetadata(xml: string): Metadata {
  let version: 2 | 4 = 2;
  let namespace = "";
  let type: { keys: string[]; properties: Property[] } | undefined;
  const types = new Map<string, { keys: string[]; properties: Property[] }>();
  const sets: { name: string; type: string; attributes: Record<string, string> }[] = [];
  const aliases = new Map<string, string>();

  const parser = new SaxesParser();
  parser.on("doctype", () => parser.fail("not allowed"));
  parser.on("error", (error) => {
    throw error;
  });
  parser.on("opentag", ({ name, attributes }) => {
    const element = name.slice(name.indexOf(":") + 1);
    const { Name = "", Type = "" } = attributes;
    if (element === "Edmx") version = attributes.Version?.startsWith("4") ? 4 : 2;
    else if (element === "Schema") {
      namespace = attributes.Namespace ?? "";
      if (attributes.Alias) aliases.set(attributes.Alias, namespace);
    } else if (element === "EntityType") types.set(`${namespace}.${Name}`, (type = { keys: [], properties: [] }));
    else if (element === "ComplexType") type = undefined;
    else if (element === "PropertyRef") type?.keys.push(Name);
    else if (element === "Property" && Type.startsWith("Edm.")) {
      const maxLength = Number(attributes.MaxLength);
      const label = attributes["sap:label"];
      type?.properties.push({
        name: Name, type: Type.slice(4), nullable: attributes.Nullable !== "false", ...(maxLength > 0 ? { maxLength } : {}), ...(label ? { label } : {}),
      });
    } else if (element === "EntitySet") sets.push({ name: Name, type: attributes.EntityType ?? "", attributes });
  });
  parser.on("closetag", ({ name }) => {
    if (name.endsWith("EntityType") || name.endsWith("ComplexType")) type = undefined;
  });
  parser.write(xml).close();

  const entities = sets.flatMap(({ name, type: typeName, attributes }): Entity[] => {
    const dot = typeName.lastIndexOf(".");
    const found = types.get(typeName) ?? types.get(`${aliases.get(typeName.slice(0, dot))}.${typeName.slice(dot + 1)}`);
    // Without simple keys nobody could name a single row
    if (!found?.keys.length || !found.keys.every((key) => found.properties.some((property) => property.name === key))) return [];
    // Drafts need further steps before anything is really saved
    const draft = found.keys.includes("IsActiveEntity");
    const may = (what: string): boolean => !draft && attributes[`sap:${what}`] !== "false";
    return [{ name, ...found, creatable: may("creatable"), updatable: may("updatable"), deletable: may("deletable") }];
  });
  return { version, entities };
}
