import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const EXAMPLE_DIR = resolve(REPO_ROOT, "examples/godot");

function readExample(relPath: string): string {
  return readFileSync(resolve(EXAMPLE_DIR, relPath), "utf8");
}

describe("Godot 4 example client", () => {
  it("contains all required project files", () => {
    const required = [
      "project.godot",
      "main.tscn",
      "main.gd",
      "README.md",
      "sdk/WorldProtocol.gd",
      "sdk/WorldClient.gd",
    ];
    for (const relPath of required) {
      expect(existsSync(resolve(EXAMPLE_DIR, relPath)), `${relPath} exists`).toBe(true);
    }
  });

  it("keeps examples/godot/sdk copies byte-for-byte in sync with sdk/godot", () => {
    for (const fileName of ["WorldProtocol.gd", "WorldClient.gd"]) {
      const generatedPath = resolve(REPO_ROOT, "sdk/godot", fileName);
      const copiedPath = resolve(EXAMPLE_DIR, "sdk", fileName);
      const generatedBytes = readFileSync(generatedPath);
      const copiedBytes = readFileSync(copiedPath);
      expect(
        copiedBytes.equals(generatedBytes),
        `examples/godot/sdk/${fileName} must be a byte-for-byte copy of sdk/godot/${fileName}; ` +
          "re-copy after `pnpm sdk:gen`",
      ).toBe(true);
      expect(copiedBytes.toString("utf8")).toBe(generatedBytes.toString("utf8"));
    }
  });

  it("configures a Godot 4 project with the 1280x800 main scene", () => {
    const project = readExample("project.godot");
    expect(project).toContain("config_version=5");
    expect(project).toContain('run/main_scene="res://main.tscn"');
    expect(project).toMatch(/config\/features=PackedStringArray\("4\.\d+"/);
    expect(project).toContain("window/size/viewport_width=1280");
    expect(project).toContain("window/size/viewport_height=800");
    expect(project).toContain('window/stretch/mode="canvas_items"');
    expect(project).not.toContain("\r\n");
  });

  it("declares a Control main scene bound to res://main.gd", () => {
    const scene = readExample("main.tscn");
    expect(scene).toContain("[gd_scene");
    expect(scene).toContain('type="Control"');
    expect(scene).toContain('path="res://main.gd"');
    expect(scene).toContain("script = ExtResource(");
    expect(scene).not.toContain("\r\n");
  });

  it("main.gd wires the generated WorldClient SDK and connection flow", () => {
    const script = readExample("main.gd");
    expect(script).toContain("extends Control");
    expect(script).toContain("WorldClient.new()");
    expect(script).toContain("add_child(_client)");
    expect(script).toContain("WorldProtocol.PROTOCOL_VERSION");
    expect(script).toContain("connect_to_world(");
    expect(script).toContain("send_command(");
    expect(script).toContain("send_ping(");
    expect(script).toContain("close_connection(");
    expect(script).toContain("is_open()");

    for (const signalName of [
      "connected_to_world",
      "joined_rejected",
      "state_received",
      "command_result_received",
      "server_error_received",
      "connection_closed",
      "client_error",
    ]) {
      expect(script, `connects WorldClient.${signalName}`).toContain(
        `_client.${signalName}.connect(`,
      );
    }

    // Form defaults, key generation and validation.
    expect(script).toContain('const DEFAULT_WS_URL := "ws://localhost:3000"');
    expect(script).toContain('"godot-player-%d-%05d"');
    expect(script).toContain("_url_edit");
    expect(script).toContain("_key_edit");
    expect(script).toContain("_token_edit");
    expect(script).toContain("_connect_button");
    expect(script).toContain("_status_label");
    expect(script).toContain("secret = true");

    // Reject reason mappings and command/server error handling.
    for (const reason of [
      "protocol_mismatch",
      "unauthorized",
      "auth_error",
      "participant_online",
      "join_failed",
    ]) {
      expect(script, `maps reject reason ${reason}`).toContain(reason);
    }
    for (const code of ["rate_limited", "unknown_command", "handler_error"]) {
      expect(script, `maps command error ${code}`).toContain(code);
    }
    expect(script).toContain("_on_joined_rejected");
    expect(script).toContain("_on_command_result_received");
    expect(script).toContain("_on_server_error_received");
    expect(script).toContain("_on_connection_closed");
    expect(script).toContain("_on_client_error");
  });

  it("main.gd implements HUD, inventory, tide/flood and action controls", () => {
    const script = readExample("main.gd");

    // Chinese HUD label mappings requested for survival.
    for (const text of ["春季", "夏季", "秋季", "冬季", "晴朗", "阴天", "小雨", "暴雨", "涨潮", "退潮"]) {
      expect(script, `HUD label ${text}`).toContain(text);
    }
    expect(script).toContain('"Tide"');
    expect(script).toContain("floodable");
    expect(script).toContain('== "high"');
    expect(script).toContain("WorldClock");
    expect(script).toContain("Weather");
    expect(script).toContain("Season");
    expect(script).toContain("Health");
    expect(script).toContain("Needs");
    expect(script).toContain("Status");
    expect(script).toContain("Inventory");
    expect(script).toContain("Equipment");
    expect(script).toContain("nearFire");
    expect(script).toContain("cold");

    // Inventory durability / spoil countdown using the SDK clock fields.
    expect(script).toContain("耐久");
    expect(script).toContain('"durability"');
    expect(script).toContain("spoilAtTick");
    expect(script).toContain("_client.current_tick");
    expect(script).toContain("_client.tick_rate");
    expect(script).toContain('.get("label")');

    // Action buttons, commands, chat and movement keys.
    for (const label of ["采集", "攻击", "喝水", "搜刮", "添柴", "发送"]) {
      expect(script, `UI label ${label}`).toContain(label);
    }
    for (const command of ["gather", "attack", "drink", "loot", "refuel", "say", "move"]) {
      expect(script, `sends command ${command}`).toContain(`"${command}"`);
    }
    expect(script).toContain('"dx"');
    expect(script).toContain('"dy"');
    expect(script).toContain("_unhandled_input");
    for (const key of ["KEY_W", "KEY_A", "KEY_S", "KEY_D", "KEY_E", "KEY_F", "KEY_R", "KEY_G", "KEY_T"]) {
      expect(script, `raw key ${key}`).toContain(key);
    }
    expect(script).toContain("KEY_UP");
    expect(script).toContain("NOTIFICATION_APPLICATION_FOCUS_OUT");
    expect(script).toContain("NOTIFICATION_WM_WINDOW_FOCUS_OUT");

    // Map/catalog events and log storage as plain Label text.
    expect(script).toContain('"map"');
    expect(script).toContain('"content"');
    expect(script).toContain('"notice"');
    expect(script).toContain('"chat"');
    expect(script).toContain('"weather"');
    expect(script).toContain('"season"');
    expect(script).toContain('"tide"');
    expect(script).toContain("const MAX_LOG_LINES := 8");
    expect(script).toContain("_log_label");
    expect(script).not.toContain("RichTextLabel");
    expect(script).not.toContain("bbcode_enabled");

    // Tile / entity rendering coverage.
    for (const token of [
      "TILE_SIZE := 20.0",
      "water",
      "sand",
      "grass",
      "forest",
      "rock",
      "tree",
      "stone",
      "driftwood",
      "berry_bush",
      "campfire",
      "crop",
      "corpse",
      "rabbit",
      "boar",
      "wolf",
      "（你）",
      "CROP_MATURE_GROWTH",
      "ResourceNode",
      "Campfire",
      "Crop",
      "_client.entities",
    ]) {
      expect(script, `rendering support for ${token}`).toContain(token);
    }
  });

  it("README documents running the server/example, controls and SDK sync", () => {
    const readme = readExample("README.md");
    expect(readme).toContain("pnpm start");
    expect(readme).toContain("godot --headless --path examples/godot --import");
    expect(readme).toContain("godot --path examples/godot");
    expect(readme).toContain("ws://localhost:3000");
    expect(readme).toContain("/worlds/");
    expect(readme).toContain("AUTH_TOKEN");
    expect(readme).toContain("participantKey");
    expect(readme).toContain("token");
    expect(readme).toContain("godot-player-");
    expect(readme).toContain("WASD");
    for (const shortcut of ["`E`", "`F`", "`R`", "`G`", "`T`"]) {
      expect(readme, `README shortcut ${shortcut}`).toContain(shortcut);
    }
    for (const command of ["gather", "attack", "drink", "loot", "refuel", "say"]) {
      expect(readme, `README command ${command}`).toContain(command);
    }
    expect(readme).toContain(
      "cp sdk/godot/WorldProtocol.gd sdk/godot/WorldClient.gd examples/godot/sdk/",
    );
    expect(readme).toContain("tests/godot-example.test.ts");
    expect(readme).toContain("byte-for-byte");
    expect(readme).toContain("EXAMPLE_WS_URL");
    expect(readme).not.toContain("\r\n");
  });
});
