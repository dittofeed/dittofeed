import { UserPropertyDefinition, UserPropertyDefinitionType } from "./types";
import { parseUserProperty } from "./userProperties";

const trait: UserPropertyDefinition = {
  type: UserPropertyDefinitionType.Trait,
  path: "postalCode",
};

function parse(value: string) {
  const result = parseUserProperty(trait, value);
  if (result.isErr()) {
    throw result.error;
  }
  return result.value;
}

describe("parseUserProperty", () => {
  it("keeps numeric-looking text that would not survive a number round trip", () => {
    expect(parse("01234")).toBe("01234");
    expect(parse("0612345678")).toBe("0612345678");
    expect(parse("12.50")).toBe("12.50");
    expect(parse("01234567890123456789")).toBe("01234567890123456789");
  });

  it("still parses plain numbers, big integers, booleans and JSON", () => {
    expect(parse("1234")).toBe(1234);
    expect(parse("12.5")).toBe(12.5);
    expect(parse("0")).toBe(0);
    expect(parse("-7")).toBe(-7);
    expect(parse("1234567890123456789")).toBe("1234567890123456789");
    expect(parse("true")).toBe(true);
    expect(parse('"01234"')).toBe("01234");
    expect(parse('{"zip":"01234"}')).toEqual({ zip: "01234" });
  });

  it("returns unparseable text unchanged", () => {
    expect(parse("Paris")).toBe("Paris");
  });
});
