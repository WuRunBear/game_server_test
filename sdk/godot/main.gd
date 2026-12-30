extends Node2D
## An observer only. Never creates a new character or needs a token.

const Client = preload("res://world_client.gd")
const COLORS := {
	"resident": Color("#fff3ba"), "rabbit": Color("#92ddff"), "fox": Color("#fa8664"),
	"vole": Color("#bab8d5"), "livestock": Color("#cbf1ba"), "player": Color("#ffc857"),
}
var client := Client.new()
var status := "Connecting..."
var center := Vector2.ZERO
var zoom := 1.0
var origin := Vector2.ZERO


func _ready() -> void:
	add_child(client)
	client.updated.connect(_refresh)
	client.resyncing.connect(_status.bind("Synchronizing..."))
	client.disconnected.connect(_status.bind("Disconnected. Press R to reconnect."))
	client.rejected.connect(_status)
	_connect_world()


func _connect_world() -> void:
	var args := OS.get_cmdline_user_args()
	var result := client.observe(args[0] if args else "ws://127.0.0.1:3000")
	if result != OK:
		_status(error_string(result))


func _status(text: String) -> void:
	status = text
	queue_redraw()


func _refresh() -> void:
	center = Vector2(client.camera.x, client.camera.y)
	_status("Town   /   tick %d   /   %d ms per step   /   %d online" % [
		client.tick, client.tick_ms, client.online_count])


func _unhandled_input(event: InputEvent) -> void:
	if event is InputEventKey and event.pressed and event.keycode == KEY_R and not event.echo:
		client.leave()
		_connect_world()
	if (event is InputEventMouseButton and event.pressed and event.button_index == MOUSE_BUTTON_LEFT
			and not client.camera.is_empty()):
		var goal: Vector2 = center + (event.position - origin) / zoom
		client.look(goal.clamp(Vector2.ZERO, Vector2.ONE * float(client.game["size"])))


func _point(row: Dictionary) -> Vector2:
	return origin + (Vector2(row.x, row.y) - center) * zoom


func _draw() -> void:
	var bounds := get_viewport_rect().size
	origin = bounds / 2.0
	zoom = maxf(0.1, minf(bounds.x, bounds.y - 104.0) / 1500.0)
	for row in client.entities.values():
		if row.kind != "habitat":
			continue
		var color := Color("#184563") if row.elevation == 0 else Color("#1b403a").lerp(
			Color("#498150"), minf(1.0, row.grass / 60.0))
		draw_rect(Rect2(_point(row) - Vector2.ONE * 50 * zoom, Vector2.ONE * 100 * zoom), color)
	for row in client.entities.values():
		if row.kind in ["granary", "house"]:
			draw_rect(Rect2(_point(row) - Vector2(6,6), Vector2(12,12)), Color("#d08a54"))
		elif COLORS.has(row.kind):
			draw_circle(_point(row), 3.5 if row.kind == "resident" else 2.5, COLORS[row.kind])
	for player in client.players.values():
		draw_circle(_point(player), 5, COLORS.player)
	draw_string(ThemeDB.fallback_font, Vector2(20,29), status)
	draw_string(ThemeDB.fallback_font, Vector2(20,bounds.y-16), "Observer    /    Click to pan    /    R to reconnect")
