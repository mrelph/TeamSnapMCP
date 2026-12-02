import { describe, it, expect, afterEach } from "vitest";
import { teamsnapClient, _setTeamSnapClient, TeamSnapClient } from "../../src/api/client.js";

class FakeClient {
  credentials: { accessToken: string } | null = { accessToken: "old-token" };
  onDisk: { accessToken: string } | null = { accessToken: "old-token" };
  reloadCredentials(): void {
    this.credentials = this.onDisk;
  }
  isAuthenticated(): boolean {
    return this.credentials !== null;
  }
}

describe("teamsnapClient proxy", () => {
  afterEach(() => _setTeamSnapClient(new TeamSnapClient()));

  it("runs methods against the real client, so logout actually drops the credential", () => {
    const real = new FakeClient();
    _setTeamSnapClient(real as unknown as TeamSnapClient);
    expect(teamsnapClient.isAuthenticated()).toBe(true);

    real.onDisk = null; // what clearCredentials() does to the stored file
    teamsnapClient.reloadCredentials();

    expect(real.credentials).toBeNull();
    expect(teamsnapClient.isAuthenticated()).toBe(false);
  });

  it("picks up a new sign-in without restarting the process", () => {
    const real = new FakeClient();
    real.credentials = null;
    real.onDisk = null;
    _setTeamSnapClient(real as unknown as TeamSnapClient);
    expect(teamsnapClient.isAuthenticated()).toBe(false);

    real.onDisk = { accessToken: "new-token" };
    teamsnapClient.reloadCredentials();

    expect(teamsnapClient.isAuthenticated()).toBe(true);
  });

  it("still works when a method is detached before being called", () => {
    const real = new FakeClient();
    _setTeamSnapClient(real as unknown as TeamSnapClient);
    const { isAuthenticated } = teamsnapClient;
    expect(isAuthenticated()).toBe(true);
  });
});
