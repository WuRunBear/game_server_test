extends Node
## WebSocket client for Godot 4. Attach to the scene tree to service the socket.
## Treat exposed dictionaries as read-only and fetch them again on updated.

signal updated
signal resyncing
signal action_result(seq: int, code: String, server_tick: int)
signal rejected(code: String)
signal disconnected

var tick := -1
var tick_ms := 50
var online_count := 0
var game: Dictionary = {}
var entities: Dictionary = {} # IDs -> complete visible records
var players: Dictionary = {}
var personal: Dictionary = {}
var camera: Dictionary = {}
var player_id := ""
var reconnect_token := "" # Only set by welcome. Never print it or put it in URLs.

var _peer: WebSocketPeer
var _hello: Dictionary = {}
var _sent := false
var _joined := false
var _seq := 0
var _deadline := 0


func observe(url: String, world_id := "town") -> Error:
	return _open(url, {"type":"observe", "worldId":world_id, "gameId":"town", "sync":"fields"})


func join_world(url: String, world_id: String, game_id: String, token := "") -> Error:
	var hello := {"type":"join", "worldId":world_id, "sync":"fields"}
	if game_id != "empty":
		hello.gameId = game_id
	if not token.is_empty():
		hello.token = token
	return _open(url, hello)


func _open(url: String, hello: Dictionary) -> Error:
	if _peer != null:
		return ERR_ALREADY_IN_USE
	var peer := WebSocketPeer.new()
	peer.inbound_buffer_size = 16 * 1024 * 1024
	var result := peer.connect_to_url(url)
	if result == OK:
		_peer = peer
		_hello = hello
		_deadline = Time.get_ticks_msec() + 15000
	return result


func _clear_view() -> void:
	tick = -1
	online_count = 0
	game = {}
	players = {}
	entities = {}
	personal = {}
	camera = {}


func leave() -> void:
	if _peer == null:
		return
	_peer.close()
	_peer = null
	_hello = {}
	_sent = false
	_joined = false
	_seq = 0
	player_id = ""
	reconnect_token = ""
	_clear_view()
	disconnected.emit()


func _process(_seconds: float) -> void:
	if _peer == null:
		return
	if not _joined and Time.get_ticks_msec() >= _deadline:
		leave()
		rejected.emit("connection_timeout")
		return
	_peer.poll()
	match _peer.get_ready_state():
		WebSocketPeer.STATE_OPEN:
			if not _sent:
				_sent = _send(_hello) == OK
			while _peer != null and _peer.get_available_packet_count() > 0:
				var message = JSON.parse_string(_peer.get_packet().get_string_from_utf8())
				if not message is Dictionary or not _peer.was_string_packet():
					leave()
					return
				_receive(message)
		WebSocketPeer.STATE_CLOSED:
			leave()


func _send(packet: Dictionary) -> Error:
	if _peer == null or _peer.get_ready_state() != WebSocketPeer.STATE_OPEN:
		return ERR_UNAVAILABLE
	return _peer.send_text(JSON.stringify(packet))


func look(center: Vector2) -> Error:
	if camera.is_empty():
		return ERR_UNAVAILABLE
	return _send({"type":"look", "x":center.x, "y":center.y})


## Send one step per updated signal while moving. Use toward for an absolute point.
func walk(direction: Vector2, toward := false) -> Error:
	if player_id.is_empty() or tick < 0:
		return ERR_UNAVAILABLE
	_seq += 1
	return _send({"type":"toward" if toward else "move", "seq":_seq,
		"x":direction.x, "y":direction.y})


## Returns a positive sequence number, or -1 if not sent. Follow action_result
## and, for timed actions, personal.working and personal.lastAction.
func act(action: String, target := "", item := "") -> int:
	if player_id.is_empty() or tick < 0:
		return -1
	_seq += 1
	var command := {"type":"act", "seq":_seq, "name":action}
	if not target.is_empty():
		command.target = target
	if not item.is_empty():
		command.item = item
	return _seq if _send(command) == OK else -1


func _index(rows: Array) -> Dictionary:
	var result := {}
	for row in rows:
		result[row.id] = row
	return result


func _update_rows(rows: Dictionary, change: Dictionary) -> bool:
	for id in change.get("remove", []):
		rows.erase(id)
	for row in change.get("upsert", []):
		rows[row.id] = row
	for row in change.get("patch", []):
		if not rows.has(row.id):
			return false
		rows[row.id] = rows[row.id].merged(row, true)
	return true


func _receive(message: Dictionary) -> void:
	match message.get("type", ""):
		"error":
			if not _joined and message.code == "invalid_message" and _hello.has("sync"):
				if _hello.sync == "fields":
					_hello.sync = "delta"
				else:
					_hello.erase("sync")
				_sent = false
				return
			if not _joined:
				leave()
			rejected.emit(message.code)
			return
		"result":
			action_result.emit(int(message.seq), message.code, int(message.tick))
			return
		"welcome", "observing", "state":
			if message.type != "state":
				_hello = {}
				_joined = true
				player_id = message.get("playerId", "")
				reconnect_token = message.get("token", "")
			var snapshot: Dictionary = message.snapshot
			players = _index(snapshot.players)
			entities = _index(snapshot.get("entities", []))
			game = snapshot.get("game", {}).get("state", {})
			online_count = int(snapshot.get("onlineCount", players.size()))
			personal = message.get("self", {})
			tick_ms = int(message.get("tickMs", 50))
			tick = int(snapshot.tick)
		"delta":
			if tick < 0:
				return
			if (message.from != tick or message.tick != tick + 1
					or not _update_rows(players, message.get("players", {}))
					or not _update_rows(entities, message.get("entities", {}))):
				_clear_view()
				resyncing.emit()
				return
			game.merge(message.get("game", {}), true)
			online_count = int(message.get("onlineCount", players.size() if game.is_empty() else online_count))
			personal = message.get("self", personal)
			tick = int(message.tick)
		_:
			return
	camera = message.get("camera", {})
	updated.emit()
