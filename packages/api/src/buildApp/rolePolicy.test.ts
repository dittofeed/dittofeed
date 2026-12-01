import { Role, RoleEnum } from "isomorphic-lib/src/types";

import {
  getRequiredRole,
  hasRequiredRole,
  isAuthorizedForRoute,
} from "./rolePolicy";

describe("rolePolicy", () => {
  describe("getRequiredRole", () => {
    it.each<[string, string, Role | null]>([
      // reads
      ["GET", "/api/journeys/", RoleEnum.Viewer],
      ["GET", "/api/segments/", RoleEnum.Viewer],
      ["GET", "/api/settings/write-keys", RoleEnum.Viewer],
      ["GET", "/api/permissions/", RoleEnum.Viewer],
      ["POST", "/api/users/", RoleEnum.Viewer],
      ["POST", "/api/users/count", RoleEnum.Viewer],
      ["POST", "/api/content/templates/render", RoleEnum.Viewer],
      // resource changes
      ["PUT", "/api/journeys/", RoleEnum.Author],
      ["DELETE", "/api/segments/v2", RoleEnum.Author],
      ["POST", "/api/broadcasts/start", RoleEnum.Author],
      ["POST", "/api/content/templates/test", RoleEnum.Author],
      ["PUT", "/api/subscription-groups/assignments", RoleEnum.Author],
      // workspace configuration and credentials
      ["PUT", "/api/settings/email-providers", RoleEnum.WorkspaceManager],
      ["DELETE", "/api/settings/write-keys", RoleEnum.WorkspaceManager],
      ["PUT", "/api/integrations/", RoleEnum.WorkspaceManager],
      ["GET", "/api/secrets/", RoleEnum.WorkspaceManager],
      ["PUT", "/api/secrets/", RoleEnum.WorkspaceManager],
      ["GET", "/api/admin-keys/", RoleEnum.WorkspaceManager],
      ["POST", "/api/admin-keys/", RoleEnum.WorkspaceManager],
      ["DELETE", "/api/users/", RoleEnum.WorkspaceManager],
      ["DELETE", "/api/users/v2", RoleEnum.WorkspaceManager],
      // member roles
      ["PUT", "/api/permissions/", RoleEnum.Admin],
      ["POST", "/api/permissions/", RoleEnum.Admin],
      ["DELETE", "/api/permissions/", RoleEnum.Admin],
      // not subject to member roles
      ["POST", "/api/webhooks/sendgrid", null],
      ["POST", "/api/admin/journeys/", null],
      ["GET", "/api/public/view-in-browser/", null],
    ])("%s %s requires %s", (method, route, expected) => {
      expect(getRequiredRole({ method, route })).toEqual(expected);
    });

    it("doesn't treat routes sharing a prefix as the same route", () => {
      expect(
        getRequiredRole({ method: "PUT", route: "/api/settings-other" }),
      ).toEqual(RoleEnum.Author);
    });
  });

  describe("hasRequiredRole", () => {
    it("accepts higher roles", () => {
      expect(
        hasRequiredRole({
          roles: [RoleEnum.Admin],
          required: RoleEnum.WorkspaceManager,
        }),
      ).toBe(true);
    });

    it("rejects lower roles", () => {
      expect(
        hasRequiredRole({
          roles: [RoleEnum.Author],
          required: RoleEnum.WorkspaceManager,
        }),
      ).toBe(false);
    });

    it("rejects members without roles", () => {
      expect(hasRequiredRole({ roles: [], required: RoleEnum.Viewer })).toBe(
        false,
      );
    });
  });

  describe("isAuthorizedForRoute", () => {
    it("prevents a viewer from changing member roles", () => {
      expect(
        isAuthorizedForRoute({
          method: "PUT",
          route: "/api/permissions/",
          roles: [RoleEnum.Viewer],
        }),
      ).toBe(false);
    });

    it("prevents a viewer from reading secrets", () => {
      expect(
        isAuthorizedForRoute({
          method: "GET",
          route: "/api/secrets/",
          roles: [RoleEnum.Viewer],
        }),
      ).toBe(false);
    });

    it("allows a viewer to read resources", () => {
      expect(
        isAuthorizedForRoute({
          method: "GET",
          route: "/api/journeys/",
          roles: [RoleEnum.Viewer],
        }),
      ).toBe(true);
    });

    it("allows an author to edit resources but not settings", () => {
      expect(
        isAuthorizedForRoute({
          method: "PUT",
          route: "/api/journeys/",
          roles: [RoleEnum.Author],
        }),
      ).toBe(true);
      expect(
        isAuthorizedForRoute({
          method: "PUT",
          route: "/api/settings/email-providers/default",
          roles: [RoleEnum.Author],
        }),
      ).toBe(false);
    });

    it("allows an admin to change member roles", () => {
      expect(
        isAuthorizedForRoute({
          method: "PUT",
          route: "/api/permissions/",
          roles: [RoleEnum.Admin],
        }),
      ).toBe(true);
    });
  });
});
