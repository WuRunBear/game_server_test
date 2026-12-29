extends Control
## Minimal Godot 4 example client for the persistent world server (survival island).
## UI is built in code from this root Control; the generated GDScript SDK lives in res://sdk/.

class GameView extends Control:
	var main = null

	func _ready() -> void:
		mouse_filter = Control.MOUSE_FILTER_STOP
		clip_contents = true
		set_process(true)

	func _process(delta: float) -> void:
		if main != null:
			main.advance_view_animation(delta)
		queue_redraw()

	func _draw() -> void:
		if main != null:
			main.draw_game_view(self, size)

	func _gui_input(event: InputEvent) -> void:
		if event is InputEventMouseButton and event.pressed and main != null:
			main.on_game_view_clicked()


# ---------------------------------------------------------------------------
# Constants and palette
# ---------------------------------------------------------------------------
const TILE_SIZE := 20.0
const CROP_MATURE_GROWTH := 400.0
const DEFAULT_WS_URL := "ws://localhost:3000"
const SQRT_HALF := 0.7071067811865476
const MAX_LOG_LINES := 8
const PING_INTERVAL_SECONDS := 10.0

const COL_BG := Color("#070c16")
const COL_PANEL := Color("#111a2e")
const COL_PANEL_BORDER := Color("#22304d")
const COL_TEXT := Color("#e6edf7")
const COL_MUTED := Color("#8ea0bd")
const COL_ACCENT := Color("#f59e0b")
const COL_OK := Color("#22c55e")
const COL_WARN := Color("#f59e0b")
const COL_ERR := Color("#ef4444")
const COL_INFO := Color("#93c5fd")
const COL_BUTTON := Color("#1a2742")
const COL_BUTTON_HOVER := Color("#223253")
const COL_BUTTON_PRESSED := Color("#0f1a30")
const COL_INPUT_BG := Color("#0a1222")
const COL_PRIMARY := Color("#2563eb")
const COL_PRIMARY_HOVER := Color("#3b82f6")
const COL_PRIMARY_PRESSED := Color("#1d4ed8")

const COL_PLAYER_OWN := Color("#f59e0b")
const COL_PLAYER_OWN_RING := Color("#fef3c7")
const COL_PLAYER_OTHER := Color("#38bdf8")
const COL_PLAYER_OTHER_RING := Color("#e0f2fe")
const COL_BOAR_BODY := Color("#9a6a3f")
const COL_BOAR_EAR := Color("#6f4526")
const COL_BOAR_OUTLINE := Color("#4a2f18")
const COL_BOAR_SNOUT := Color("#c79b6d")
const COL_WOLF_BODY := Color("#c2413f")
const COL_WOLF_EAR := Color("#8f2c2c")
const COL_WOLF_OUTLINE := Color("#5c1717")
const COL_WOLF_MUZZLE := Color("#7f1d1d")
const COL_WOLF_EYE := Color("#fde047")
const COL_EYE_DARK := Color("#1f2937")
const COL_RABBIT_BODY := Color("#fafaf9")
const COL_RABBIT_OUTLINE := Color("#a8a29e")
const COL_RABBIT_HEAD := Color("#ffffff")
const COL_RABBIT_PINK := Color("#fbcfe8")
const COL_RABBIT_NOSE := Color("#f472b6")
const COL_TREE_CANOPY := Color("#1f6b3a")
const COL_TREE_LIGHT := Color("#2f8f4e")
const COL_TREE_HI := Color("#49b06a")
const COL_TRUNK := Color("#6b4526")
const COL_TREE_OUTLINE := Color(0.03, 0.13, 0.07, 0.65)
const COL_STONE := Color("#9aa2ad")
const COL_STONE_OUTLINE := Color("#4b5563")
const COL_DRIFT_DARK := Color("#5f3d22")
const COL_DRIFT_MID := Color("#b07a4a")
const COL_DRIFT_BRANCH := Color("#8a5a34")
const COL_DRIFT_END := Color("#d8a878")
const COL_BUSH := Color("#2b7a4b")
const COL_BUSH_LIGHT := Color("#3c9a5f")
const COL_BERRY := Color("#e04fa8")
const COL_FIRE_LOG := Color("#5b3620")
const COL_FIRE_LOG_OUT := Color("#2c313a")
const COL_FIRE_OUTER := Color("#fb923c")
const COL_FIRE_INNER := Color("#fde047")
const COL_ASH := Color("#3a404a")
const COL_ASH_LIGHT := Color("#5b6470")
const COL_CROP_SOIL := Color("#5f4a36")
const COL_CROP_SOIL_READY := Color("#7c5a33")
const COL_CROP_STEM := Color("#3f7a3f")
const COL_CROP_LEAF := Color("#4d9a58")
const COL_CROP_READY := Color("#84cc16")
const COL_CROP_GOLD := Color("#facc15")
const COL_CORPSE_STONE := Color("#a8b0bb")
const COL_CORPSE_OUTLINE := Color("#4b5563")
const COL_CORPSE_ENGRAVE := Color("#5b6472")
const COL_UNKNOWN := Color("#a78bfa")
const COL_BAR_BG := Color(0.02, 0.04, 0.09, 0.82)
const COL_WATER := Color("#20669c")
const COL_WATER_HIGH := Color("#2878b4")
const COL_LABEL_TEXT := Color("#f8fafc")
const COL_LABEL_OUTLINE := Color(0.02, 0.04, 0.08, 0.9)

const SEASON_LABELS := {
	"spring": "春季",
	"summer": "夏季",
	"autumn": "秋季",
	"winter": "冬季",
}
const WEATHER_LABELS := {
	"clear": "晴朗",
	"overcast": "阴天",
	"rain": "小雨",
	"storm": "暴雨",
}
const TIDE_LABELS := {
	"high": "涨潮",
	"low": "退潮",
}
const KIND_LABELS := {
	"player": "玩家",
	"tree": "树",
	"stone": "岩石",
	"driftwood": "浮木",
	"berry_bush": "浆果丛",
	"campfire": "篝火",
	"boar": "野猪",
	"wolf": "狼",
	"rabbit": "野兔",
	"crop": "作物",
	"corpse": "遗体",
	"world": "世界",
}
const TILE_FALLBACK_BIOMES := {
	"0": "water",
	"1": "sand",
	"2": "grass",
	"3": "forest",
	"4": "rock",
}
const REJECT_TEXT := {
	"protocol_mismatch": "协议版本不匹配",
	"participant_online": "该身份已在线，请稍候重试或更换身份",
	"join_failed": "服务器加入失败",
	"unauthorized": "访问令牌无效或缺失",
	"auth_error": "服务器鉴权异常",
}
const ERROR_TEXT := {
	"invalid_message": "消息无效",
	"message_too_large": "消息过大",
	"not_joined": "尚未加入世界",
	"already_joined": "已经加入世界",
	"unknown_command": "未知命令",
}
const COMMAND_ERROR_TEXT := {
	"rate_limited": "操作过快，请稍后再试",
	"unknown_command": "服务器不支持该操作",
	"handler_error": "服务器执行操作失败",
	"forbidden": "当前角色无权执行该操作",
}
const MOVE_BY_KEY := {
	KEY_W: Vector2(0, -1),
	KEY_UP: Vector2(0, -1),
	KEY_S: Vector2(0, 1),
	KEY_DOWN: Vector2(0, 1),
	KEY_A: Vector2(-1, 0),
	KEY_LEFT: Vector2(-1, 0),
	KEY_D: Vector2(1, 0),
	KEY_RIGHT: Vector2(1, 0),
}


# ---------------------------------------------------------------------------
# State
# ---------------------------------------------------------------------------
var _client: WorldClient = null
var _view = null

var _url_edit: LineEdit = null
var _key_edit: LineEdit = null
var _token_edit: LineEdit = null
var _random_key_button: Button = null
var _connect_button: Button = null
var _status_label: Label = null
var _conn_meta_label: Label = null

var _hud_clock_label: Label = null
var _hud_weather_label: Label = null
var _hud_tide_label: Label = null
var _hud_status_label: Label = null
var _hud_net_label: Label = null

var _player_info_label: Label = null
var _cond_label: Label = null
var _hp_bar: ProgressBar = null
var _hp_val: Label = null
var _hunger_bar: ProgressBar = null
var _hunger_val: Label = null
var _thirst_bar: ProgressBar = null
var _thirst_val: Label = null
var _action_buttons: Array[Button] = []

var _equip_label: Label = null
var _inventory_label: Label = null

var _log_label: Label = null
var _log_lines: Array[String] = []
var _chat_edit: LineEdit = null
var _chat_send_button: Button = null

var _connection_state: String = "off"
var _status_text: String = "未连接"
var _joined: bool = false
var _manual_disconnect: bool = false
var _rejected: bool = false
var _last_rtt_ms: float = -1.0

var _map: Dictionary = {}
var _content_items: Dictionary = {}
var _content_recipes: Array = []

var _pressed_moves: Dictionary = {}
var _last_intent: Vector2 = Vector2.ZERO
var _hud_timer: float = 0.0
var _ping_timer: float = 0.0
var _anim_time: float = 0.0


# ---------------------------------------------------------------------------
# Lifecycle
# ---------------------------------------------------------------------------
func _ready() -> void:
	set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)
	_build_ui()
	_key_edit.text = _generate_key()
	_url_edit.text = DEFAULT_WS_URL
	_ensure_client()
	_set_connection_ui("off", "未连接")
	_append_log("欢迎使用生存岛 Godot 客户端。输入服务器地址后点击「连接」（WASD/方向键移动，E 采集，F 攻击，R 喝水，G 搜刮，T 添柴）。")
	_update_hud()
	_queue_view_redraw()
	_apply_env_autoconnect()


func _process(delta: float) -> void:
	_hud_timer += delta
	if _hud_timer >= 0.25:
		_hud_timer = 0.0
		_update_hud()
	if _joined and _client != null and _client.is_open():
		_ping_timer += delta
		if _ping_timer >= PING_INTERVAL_SECONDS:
			_ping_timer = 0.0
			_client.send_ping(Time.get_ticks_msec())


func _notification(what: int) -> void:
	if what == NOTIFICATION_APPLICATION_FOCUS_OUT or what == NOTIFICATION_WM_WINDOW_FOCUS_OUT:
		_release_movement()


func _apply_env_autoconnect() -> void:
	# Optional smoke-test helper: EXAMPLE_WS_URL=ws://127.0.0.1:3000 starts a connection on launch.
	var env_url := OS.get_environment("EXAMPLE_WS_URL").strip_edges()
	if env_url.is_empty():
		return
	_url_edit.text = env_url
	var env_key := OS.get_environment("EXAMPLE_PLAYER_KEY").strip_edges()
	if not env_key.is_empty():
		_key_edit.text = env_key
	var env_token := OS.get_environment("EXAMPLE_AUTH_TOKEN").strip_edges()
	if not env_token.is_empty():
		_token_edit.text = env_token
	call_deferred("_connect")


# ---------------------------------------------------------------------------
# UI construction
# ---------------------------------------------------------------------------
func _build_ui() -> void:
	theme = _make_theme()

	var bg := ColorRect.new()
	bg.color = COL_BG
	bg.mouse_filter = Control.MOUSE_FILTER_IGNORE
	add_child(bg)
	bg.set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)

	var outer := MarginContainer.new()
	outer.add_theme_constant_override("margin_left", 10)
	outer.add_theme_constant_override("margin_right", 10)
	outer.add_theme_constant_override("margin_top", 10)
	outer.add_theme_constant_override("margin_bottom", 10)
	add_child(outer)
	outer.set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)

	var root_box := VBoxContainer.new()
	root_box.add_theme_constant_override("separation", 8)
	outer.add_child(root_box)

	_build_header(root_box)

	var body := HBoxContainer.new()
	body.size_flags_vertical = Control.SIZE_EXPAND_FILL
	body.add_theme_constant_override("separation", 10)
	root_box.add_child(body)

	_build_left_column(body)
	_build_sidebar(body)


func _build_header(parent: Control) -> void:
	var panel := PanelContainer.new()
	panel.add_theme_stylebox_override("panel", _make_panel_style())
	parent.add_child(panel)

	var margin := MarginContainer.new()
	margin.add_theme_constant_override("margin_left", 12)
	margin.add_theme_constant_override("margin_right", 12)
	margin.add_theme_constant_override("margin_top", 7)
	margin.add_theme_constant_override("margin_bottom", 7)
	panel.add_child(margin)

	var row := HBoxContainer.new()
	row.add_theme_constant_override("separation", 14)
	margin.add_child(row)

	row.add_child(_make_label("生存岛 · Godot 客户端", 17, COL_ACCENT))

	var spacer := Control.new()
	spacer.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	row.add_child(spacer)

	_hud_clock_label = _make_label("第 — 天 --:-- · 季节 — · —", 13, COL_TEXT)
	row.add_child(_hud_clock_label)
	_hud_weather_label = _make_label("天气：—", 13, Color("#cbd5e1"))
	row.add_child(_hud_weather_label)
	_hud_tide_label = _make_label("潮汐：—", 13, Color("#7dd3fc"))
	row.add_child(_hud_tide_label)
	_hud_status_label = _make_label("未连接", 13, COL_MUTED)
	row.add_child(_hud_status_label)
	_hud_net_label = _make_label("tick — · — Hz", 13, COL_MUTED)
	row.add_child(_hud_net_label)


func _build_left_column(parent: Control) -> void:
	var left := VBoxContainer.new()
	left.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	left.size_flags_vertical = Control.SIZE_EXPAND_FILL
	left.add_theme_constant_override("separation", 8)
	parent.add_child(left)

	var game_panel := PanelContainer.new()
	game_panel.size_flags_vertical = Control.SIZE_EXPAND_FILL
	game_panel.add_theme_stylebox_override("panel", _make_panel_style())
	left.add_child(game_panel)

	_view = GameView.new()
	_view.name = "GameView"
	_view.main = self
	_view.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	_view.size_flags_vertical = Control.SIZE_EXPAND_FILL
	_view.custom_minimum_size = Vector2(320, 320)
	_view.clip_contents = true
	game_panel.add_child(_view)

	var chat_panel := PanelContainer.new()
	chat_panel.custom_minimum_size = Vector2(0, 190)
	chat_panel.add_theme_stylebox_override("panel", _make_panel_style())
	left.add_child(chat_panel)

	var chat_box := _panel_body(chat_panel)
	chat_box.add_child(_make_label("消息与日志", 12, COL_MUTED))

	_log_label = _make_label("", 12, COL_TEXT)
	_log_label.custom_minimum_size = Vector2(0, 112)
	_log_label.size_flags_vertical = Control.SIZE_EXPAND_FILL
	_log_label.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	_log_label.max_lines_visible = MAX_LOG_LINES
	_log_label.mouse_filter = Control.MOUSE_FILTER_IGNORE
	chat_box.add_child(_log_label)

	var chat_row := HBoxContainer.new()
	chat_row.add_theme_constant_override("separation", 6)
	chat_box.add_child(chat_row)

	_chat_edit = _make_line_edit("", "输入聊天内容，回车发送…", 120)
	_chat_edit.text_submitted.connect(_on_chat_submitted)
	_chat_edit.focus_entered.connect(_on_text_focus_entered)
	chat_row.add_child(_chat_edit)

	_chat_send_button = _make_button("发送")
	_apply_primary_style(_chat_send_button)
	_chat_send_button.pressed.connect(_on_chat_send_pressed)
	chat_row.add_child(_chat_send_button)


func _build_sidebar(parent: Control) -> void:
	var scroll := ScrollContainer.new()
	scroll.custom_minimum_size = Vector2(380, 0)
	scroll.size_flags_vertical = Control.SIZE_EXPAND_FILL
	scroll.horizontal_scroll_mode = ScrollContainer.SCROLL_MODE_DISABLED
	parent.add_child(scroll)

	var side := VBoxContainer.new()
	side.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	side.add_theme_constant_override("separation", 8)
	scroll.add_child(side)

	_build_connection_panel(side)
	_build_stats_panel(side)
	_build_inventory_panel(side)


func _build_connection_panel(parent: Control) -> void:
	var box := _make_panel(parent, "连接")

	var url_row := _make_field_row(box, "服务器")
	_url_edit = _make_line_edit("", "ws://localhost:3000", 256)
	_url_edit.text_submitted.connect(_on_connect_field_submitted)
	_url_edit.focus_entered.connect(_on_text_focus_entered)
	url_row.add_child(_url_edit)

	var key_row := _make_field_row(box, "参与者")
	_key_edit = _make_line_edit("", "participantKey", 128)
	_key_edit.text_submitted.connect(_on_connect_field_submitted)
	_key_edit.focus_entered.connect(_on_text_focus_entered)
	key_row.add_child(_key_edit)
	_random_key_button = _make_button("随机")
	_random_key_button.tooltip_text = "生成新的随机参与者标识"
	_random_key_button.pressed.connect(_on_random_key_pressed)
	key_row.add_child(_random_key_button)

	var token_row := _make_field_row(box, "令牌")
	_token_edit = _make_line_edit("", "可选；服务器启用 AUTH_TOKEN 时填写", 512)
	_token_edit.secret = true
	_token_edit.secret_character = "*"
	_token_edit.text_submitted.connect(_on_connect_field_submitted)
	_token_edit.focus_entered.connect(_on_text_focus_entered)
	token_row.add_child(_token_edit)

	var action_row := HBoxContainer.new()
	action_row.add_theme_constant_override("separation", 8)
	box.add_child(action_row)

	_connect_button = _make_button("连接")
	_connect_button.name = "ConnectButton"
	_connect_button.custom_minimum_size = Vector2(92, 0)
	_apply_primary_style(_connect_button)
	_connect_button.pressed.connect(_on_connect_button_pressed)
	action_row.add_child(_connect_button)

	_status_label = _make_label("未连接", 12, COL_MUTED)
	_status_label.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	_status_label.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	action_row.add_child(_status_label)

	_conn_meta_label = _make_label("未加入世界", 11, COL_MUTED)
	_conn_meta_label.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	box.add_child(_conn_meta_label)

	var hint := _make_label("先启动服务器：在仓库根目录执行 pnpm start（默认 ws://localhost:3000）。多世界地址：ws://host:3000/worlds/<世界ID>。", 11, COL_MUTED)
	hint.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	box.add_child(hint)


func _build_stats_panel(parent: Control) -> void:
	var box := _make_panel(parent, "状态与动作")

	_player_info_label = _make_label("未绑定角色", 12, COL_MUTED)
	box.add_child(_player_info_label)
	_cond_label = _make_label("状态：—", 12, COL_MUTED)
	box.add_child(_cond_label)

	var bars := GridContainer.new()
	bars.columns = 3
	bars.add_theme_constant_override("h_separation", 8)
	bars.add_theme_constant_override("v_separation", 4)
	box.add_child(bars)

	var hp := _add_stat_row(bars, "生命", Color("#ef4444"))
	_hp_bar = hp[0]
	_hp_val = hp[1]
	var hunger := _add_stat_row(bars, "饥饿", Color("#f59e0b"))
	_hunger_bar = hunger[0]
	_hunger_val = hunger[1]
	var thirst := _add_stat_row(bars, "口渴", Color("#38bdf8"))
	_thirst_bar = thirst[0]
	_thirst_val = thirst[1]

	var actions := GridContainer.new()
	actions.columns = 3
	actions.add_theme_constant_override("h_separation", 6)
	actions.add_theme_constant_override("v_separation", 6)
	box.add_child(actions)

	var gather_btn := _make_action_button("采集 (E)", "采集附近资源或成熟作物（快捷键 E）")
	gather_btn.pressed.connect(_on_gather_pressed)
	actions.add_child(gather_btn)
	var attack_btn := _make_action_button("攻击 (F)", "攻击附近敌人或猎物（快捷键 F）")
	attack_btn.pressed.connect(_on_attack_pressed)
	actions.add_child(attack_btn)
	var drink_btn := _make_action_button("喝水 (R)", "在水边喝水（快捷键 R）")
	drink_btn.pressed.connect(_on_drink_pressed)
	actions.add_child(drink_btn)
	var loot_btn := _make_action_button("搜刮 (G)", "搜刮附近遗体（快捷键 G）")
	loot_btn.pressed.connect(_on_loot_pressed)
	actions.add_child(loot_btn)
	var refuel_btn := _make_action_button("添柴 (T)", "为附近篝火添柴（快捷键 T）")
	refuel_btn.pressed.connect(_on_refuel_pressed)
	actions.add_child(refuel_btn)

	var hint := _make_label("WASD / 方向键移动（松开即停止）；输入框聚焦时不会触发快捷键。", 11, COL_MUTED)
	hint.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	box.add_child(hint)


func _build_inventory_panel(parent: Control) -> void:
	var box := _make_panel(parent, "背包与装备")
	_equip_label = _make_label("装备 — 工具：无 ｜ 武器：无", 12, COL_TEXT)
	_equip_label.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	box.add_child(_equip_label)
	_inventory_label = _make_label("（未加入世界）", 12, COL_TEXT)
	_inventory_label.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	box.add_child(_inventory_label)
	var hint := _make_label("物品名称来自 content 事件；耐久与腐坏倒计时在服务器提供时显示。", 11, COL_MUTED)
	hint.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	box.add_child(hint)


func _make_theme() -> Theme:
	var ui_theme := Theme.new()
	var font := SystemFont.new()
	font.font_names = PackedStringArray([
		"Noto Sans CJK SC", "Noto Sans SC", "Source Han Sans SC",
		"WenQuanYi Micro Hei", "Microsoft YaHei", "PingFang SC",
		"Heiti SC", "Arial Unicode MS", "sans-serif",
	])
	font.allow_system_fallback = true
	ui_theme.default_font = font
	ui_theme.default_font_size = 13
	ui_theme.set_color("font_color", "Label", COL_TEXT)

	ui_theme.set_stylebox("normal", "Button", _make_button_style(COL_BUTTON, COL_PANEL_BORDER))
	ui_theme.set_stylebox("hover", "Button", _make_button_style(COL_BUTTON_HOVER, Color("#33487a")))
	ui_theme.set_stylebox("pressed", "Button", _make_button_style(COL_BUTTON_PRESSED, COL_PRIMARY_HOVER))
	ui_theme.set_stylebox("disabled", "Button", _make_button_style(Color("#131c2e"), Color("#1c2840")))
	ui_theme.set_color("font_color", "Button", COL_TEXT)
	ui_theme.set_color("font_hover_color", "Button", Color("#ffffff"))
	ui_theme.set_color("font_pressed_color", "Button", Color("#ffffff"))
	ui_theme.set_color("font_disabled_color", "Button", Color(0.55, 0.62, 0.74, 0.6))

	ui_theme.set_stylebox("normal", "LineEdit", _make_button_style(COL_INPUT_BG, COL_PANEL_BORDER, 6))
	var le_focus := _make_button_style(COL_INPUT_BG, COL_PRIMARY_HOVER, 6)
	le_focus.set_border_width_all(2)
	ui_theme.set_stylebox("focus", "LineEdit", le_focus)
	ui_theme.set_stylebox("read_only", "LineEdit", _make_button_style(Color("#0c1424"), Color("#1b263c"), 6))
	ui_theme.set_color("font_color", "LineEdit", COL_TEXT)
	ui_theme.set_color("font_placeholder_color", "LineEdit", Color("#5f7192"))
	ui_theme.set_color("font_readonly_color", "LineEdit", COL_MUTED)
	ui_theme.set_constant("minimum_character_width", "LineEdit", 4)
	return ui_theme


func _make_button_style(bg: Color, border: Color, radius: int = 6) -> StyleBoxFlat:
	var sb := StyleBoxFlat.new()
	sb.bg_color = bg
	sb.border_color = border
	sb.set_border_width_all(1)
	sb.set_corner_radius_all(radius)
	sb.set_content_margin_all(6.0)
	return sb


func _make_panel_style() -> StyleBoxFlat:
	var sb := StyleBoxFlat.new()
	sb.bg_color = COL_PANEL
	sb.border_color = COL_PANEL_BORDER
	sb.set_border_width_all(1)
	sb.set_corner_radius_all(8)
	sb.set_content_margin_all(0.0)
	return sb


func _make_bar_style(color: Color) -> StyleBoxFlat:
	var sb := StyleBoxFlat.new()
	sb.bg_color = color
	sb.set_corner_radius_all(3)
	sb.set_content_margin_all(0.0)
	return sb


func _make_label(text: String, font_size: int = 13, color: Color = COL_TEXT) -> Label:
	var label := Label.new()
	label.text = text
	label.add_theme_font_size_override("font_size", font_size)
	label.add_theme_color_override("font_color", color)
	return label


func _make_button(text: String) -> Button:
	var button := Button.new()
	button.text = text
	button.focus_mode = Control.FOCUS_NONE
	button.custom_minimum_size = Vector2(0, 28)
	return button


func _make_action_button(text: String, tooltip: String) -> Button:
	var button := _make_button(text)
	button.tooltip_text = tooltip
	button.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	_action_buttons.append(button)
	return button


func _apply_primary_style(button: Button) -> void:
	button.add_theme_stylebox_override("normal", _make_button_style(COL_PRIMARY, COL_PRIMARY_HOVER))
	button.add_theme_stylebox_override("hover", _make_button_style(COL_PRIMARY_HOVER, Color("#60a5fa")))
	button.add_theme_stylebox_override("pressed", _make_button_style(COL_PRIMARY_PRESSED, COL_PRIMARY_HOVER))


func _make_line_edit(text: String, placeholder: String, max_len: int = 0) -> LineEdit:
	var edit := LineEdit.new()
	edit.text = text
	edit.placeholder_text = placeholder
	if max_len > 0:
		edit.max_length = max_len
	edit.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	return edit


func _make_panel(parent: Control, title: String) -> VBoxContainer:
	var panel := PanelContainer.new()
	panel.add_theme_stylebox_override("panel", _make_panel_style())
	parent.add_child(panel)
	var box := _panel_body(panel)
	box.add_child(_make_label(title, 12, COL_MUTED))
	return box


func _panel_body(panel: PanelContainer) -> VBoxContainer:
	var margin := MarginContainer.new()
	margin.add_theme_constant_override("margin_left", 10)
	margin.add_theme_constant_override("margin_right", 10)
	margin.add_theme_constant_override("margin_top", 8)
	margin.add_theme_constant_override("margin_bottom", 8)
	panel.add_child(margin)
	var box := VBoxContainer.new()
	box.add_theme_constant_override("separation", 6)
	margin.add_child(box)
	return box


func _make_field_row(parent: Control, label_text: String) -> HBoxContainer:
	var row := HBoxContainer.new()
	row.add_theme_constant_override("separation", 6)
	parent.add_child(row)
	var label := _make_label(label_text, 12, COL_MUTED)
	label.custom_minimum_size = Vector2(52, 0)
	row.add_child(label)
	return row


func _add_stat_row(grid: GridContainer, title: String, fill_color: Color) -> Array:
	var name_label := _make_label(title, 12, COL_TEXT)
	name_label.custom_minimum_size = Vector2(36, 0)
	grid.add_child(name_label)

	var bar := ProgressBar.new()
	bar.show_percentage = false
	bar.min_value = 0.0
	bar.max_value = 100.0
	bar.value = 0.0
	bar.custom_minimum_size = Vector2(150, 14)
	bar.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	bar.size_flags_vertical = Control.SIZE_SHRINK_CENTER
	bar.add_theme_stylebox_override("background", _make_bar_style(COL_INPUT_BG))
	bar.add_theme_stylebox_override("fill", _make_bar_style(fill_color))
	grid.add_child(bar)

	var value_label := _make_label("—", 12, COL_MUTED)
	value_label.custom_minimum_size = Vector2(76, 0)
	value_label.horizontal_alignment = HORIZONTAL_ALIGNMENT_RIGHT
	grid.add_child(value_label)
	return [bar, value_label]


# ---------------------------------------------------------------------------
# Connection flow
# ---------------------------------------------------------------------------
func _ensure_client() -> void:
	if _client != null:
		return
	_client = WorldClient.new()
	_client.name = "WorldClient"
	add_child(_client)
	_client.connected_to_world.connect(_on_connected_to_world)
	_client.joined_rejected.connect(_on_joined_rejected)
	_client.state_received.connect(_on_state_received)
	_client.command_result_received.connect(_on_command_result_received)
	_client.server_error_received.connect(_on_server_error_received)
	_client.pong_received.connect(_on_pong_received)
	_client.connection_closed.connect(_on_connection_closed)
	_client.client_error.connect(_on_client_error)


func _generate_key() -> String:
	var ts := int(Time.get_unix_time_from_system())
	var rnd := absi(hash([Time.get_ticks_usec(), ts, randi()])) % 100000
	return "godot-player-%d-%05d" % [ts, rnd]


func _has_control_chars(value: String) -> bool:
	for i in range(value.length()):
		var code := value.unicode_at(i)
		if code < 32:
			return true
	return false


func _on_connect_field_submitted(_text: String) -> void:
	if _connection_state != "connecting" and _connection_state != "joined":
		_connect()


func _on_connect_button_pressed() -> void:
	if _connection_state == "connecting" or _connection_state == "joined":
		_disconnect()
	else:
		_connect()


func _on_random_key_pressed() -> void:
	_key_edit.text = _generate_key()
	_release_text_focus()
	_key_edit.grab_focus()
	_key_edit.caret_column = _key_edit.text.length()


func _connect() -> void:
	if _connection_state == "connecting" or _connection_state == "joined":
		return
	var url := _url_edit.text.strip_edges()
	var lower := url.to_lower()
	if url.length() <= 5 or not (lower.begins_with("ws://") or lower.begins_with("wss://")):
		_append_log("服务器地址无效：需以 ws:// 或 wss:// 开头")
		_set_connection_ui("error", "服务器地址无效", "地址无效")
		return
	var key := _key_edit.text.strip_edges()
	if key.length() > WorldProtocol.PARTICIPANT_KEY_MAX:
		_append_log("参与者标识过长（最多 128 个字符）")
		_set_connection_ui("error", "参与者标识过长", "输入无效")
		return
	if _has_control_chars(key):
		_append_log("参与者标识不能包含控制字符")
		_set_connection_ui("error", "参与者标识包含控制字符", "输入无效")
		return
	var token := _token_edit.text.strip_edges()
	if token.length() > WorldProtocol.TOKEN_MAX:
		_append_log("访问令牌过长（最多 512 个字符）")
		_set_connection_ui("error", "访问令牌过长", "输入无效")
		return
	if _has_control_chars(token):
		_append_log("访问令牌不能包含控制字符")
		_set_connection_ui("error", "访问令牌包含控制字符", "输入无效")
		return

	_ensure_client()
	_manual_disconnect = false
	_rejected = false
	_joined = false
	_last_rtt_ms = -1.0
	_last_intent = Vector2.ZERO
	_pressed_moves.clear()
	_ping_timer = 0.0
	_clear_world_cache()
	_release_text_focus()
	_append_log("正在连接 " + _clean_text(url, 120) + " …")
	_set_connection_ui("connecting", "连接中…", "连接中…")

	var err: int = _client.connect_to_world(url, key, token)
	if err != OK:
		if _connection_state == "connecting":
			_set_connection_ui("error", "无法连接服务器", "连接失败")
		_update_hud()
		_queue_view_redraw()


func _disconnect() -> void:
	if _client == null:
		return
	if _joined and _client.is_open():
		# Best-effort zero intent so the server stops the player promptly.
		_client.send_command("move", {"dx": 0.0, "dy": 0.0})
	_manual_disconnect = true
	_joined = false
	_last_intent = Vector2.ZERO
	_pressed_moves.clear()
	_client.close_connection(1000, "client disconnect")
	_clear_world_cache()
	_release_text_focus()
	_set_connection_ui("off", "未连接")
	_append_log("已断开连接")
	_update_hud()
	_queue_view_redraw()


func _on_connected_to_world(welcome: Dictionary) -> void:
	var protocol := int(_num(welcome.get("protocol"), 0.0))
	if protocol != WorldProtocol.PROTOCOL_VERSION:
		_append_log("协议版本不匹配：服务器 %d，客户端 %d" % [protocol, WorldProtocol.PROTOCOL_VERSION])
		_joined = false
		_client.close_connection(1001, "protocol mismatch")
		_set_connection_ui("error", "协议版本不匹配", "协议错误")
		_update_hud()
		return
	_joined = true
	_rejected = false
	_manual_disconnect = false
	_ping_timer = 0.0
	_last_intent = Vector2.ZERO
	_clear_world_cache()
	if not _client.participant_key.is_empty():
		_key_edit.text = _client.participant_key
	var own_id := _client.own_entity_id
	var entity_text := ("#" + str(own_id)) if own_id >= 0 else "未绑定"
	_append_log("已加入世界：身份 %s，实体 %s，会话 %s" % [
		_clean_text(_client.participant_key, 48),
		entity_text,
		_short_id(_client.session_id),
	])
	_release_text_focus()
	_set_connection_ui("joined", "已加入世界", "已加入世界")
	print("[godot-example] joined as %s (entity %s)" % [_client.participant_key, entity_text])
	_client.send_ping(Time.get_ticks_msec())
	_update_hud()
	_queue_view_redraw()


func _on_joined_rejected(reason: String) -> void:
	_rejected = true
	_joined = false
	_clear_world_cache()
	var text: String = REJECT_TEXT.get(reason, "加入被拒绝（%s）" % _clean_text(reason, 40))
	_append_log("加入被拒绝：%s（%s）" % [text, _clean_text(reason, 40)])
	_set_connection_ui("error", "加入被拒绝：" + text, "加入被拒绝")
	print("[godot-example] rejected: %s" % reason)
	_update_hud()
	_queue_view_redraw()


func _on_connection_closed(code: int, reason: String) -> void:
	var was_manual := _manual_disconnect
	var was_state := _connection_state
	var was_rejected := _rejected
	_manual_disconnect = false
	_joined = false
	_last_intent = Vector2.ZERO
	_last_rtt_ms = -1.0
	_pressed_moves.clear()
	_clear_world_cache()
	_refresh_connection_controls()

	if was_manual:
		if _connection_state != "off":
			_set_connection_ui("off", "未连接")
		_update_hud()
		_queue_view_redraw()
		return

	if was_state == "off":
		pass
	elif was_state == "error":
		if was_rejected or code != 1000:
			_append_log("连接已被服务器关闭（code %d）" % code)
	else:
		var detail := ""
		if code != 0:
			detail = "code %d" % code
		var clean_reason := _clean_text(reason, 80)
		if not clean_reason.is_empty():
			detail += ("，" if not detail.is_empty() else "") + clean_reason
		var suffix := ("（%s）" % detail) if not detail.is_empty() else ""
		_append_log("连接已断开" + suffix + "；请确认服务器已启动，且地址、令牌与身份正确")
		_set_connection_ui("error", "连接已断开" + suffix, "连接已断开")
	_update_hud()
	_queue_view_redraw()


func _on_client_error(message: String) -> void:
	var text := _clean_text(message, 200)
	_append_log("客户端错误：" + text)
	if _connection_state == "connecting":
		_joined = false
		_set_connection_ui("error", "无法连接：" + text, "连接失败")
		_update_hud()
		_queue_view_redraw()


func _set_connection_ui(state: String, text: String, short_text: String = "") -> void:
	_connection_state = state
	_status_text = text
	if _status_label != null:
		_status_label.text = text
		_status_label.add_theme_color_override("font_color", _state_color(state))
	if _hud_status_label != null:
		var short := short_text
		if short.is_empty():
			match state:
				"off": short = "未连接"
				"connecting": short = "连接中…"
				"joined": short = "已加入世界"
				_: short = "连接异常"
		_hud_status_label.text = short
		_hud_status_label.add_theme_color_override("font_color", _state_color(state))
	_refresh_connection_controls()


func _state_color(state: String) -> Color:
	match state:
		"joined": return COL_OK
		"connecting": return COL_WARN
		"error": return COL_ERR
		_: return COL_MUTED


func _refresh_connection_controls() -> void:
	if _connect_button == null:
		return
	var locked := _connection_state == "connecting" or _connection_state == "joined"
	_url_edit.editable = not locked
	_key_edit.editable = not locked
	_token_edit.editable = not locked
	_random_key_button.disabled = locked
	_connect_button.text = "断开" if locked else "连接"
	var dim := Color(1.0, 1.0, 1.0, 0.62) if locked else Color(1.0, 1.0, 1.0, 1.0)
	_url_edit.modulate = dim
	_key_edit.modulate = dim
	_token_edit.modulate = dim
	_random_key_button.modulate = dim


# ---------------------------------------------------------------------------
# Commands, movement, chat
# ---------------------------------------------------------------------------
func _send_command(command_name: String, payload) -> bool:
	if _client == null or not _joined or not _client.is_open():
		_append_log("尚未加入世界，无法发送操作")
		return false
	var request_id: String = _client.send_command(command_name, payload)
	if request_id.is_empty():
		_append_log("发送失败")
		return false
	return true


func _on_gather_pressed() -> void:
	_release_text_focus_after_action()
	_send_command("gather", {})


func _on_attack_pressed() -> void:
	_release_text_focus_after_action()
	_send_command("attack", {})


func _on_drink_pressed() -> void:
	_release_text_focus_after_action()
	_send_command("drink", {})


func _on_loot_pressed() -> void:
	_release_text_focus_after_action()
	_send_command("loot", {})


func _on_refuel_pressed() -> void:
	_release_text_focus_after_action()
	_send_command("refuel", {})


func _release_text_focus_after_action() -> void:
	# Clicking an action button should return keyboard control to movement.
	_release_text_focus()


func _on_chat_submitted(_text: String) -> void:
	_send_chat()


func _on_chat_send_pressed() -> void:
	_send_chat()


func _send_chat() -> void:
	if _chat_edit == null:
		return
	# Strip control characters (keep ordinary spaces) and trim before sending.
	var cleaned := _strip_control_keep_spaces(_chat_edit.text).strip_edges()
	if cleaned.is_empty():
		return
	if cleaned.length() > 120:
		cleaned = cleaned.substr(0, 120)
	if _send_command("say", {"text": cleaned}):
		_chat_edit.text = ""
	_release_text_focus()


func _strip_control_keep_spaces(value: String) -> String:
	var out := ""
	for i in range(value.length()):
		var code := value.unicode_at(i)
		if code >= 32 and code != 127:
			out += String.chr(code)
	return out


func _is_typing() -> bool:
	var focus := get_viewport().gui_get_focus_owner()
	return focus is LineEdit or focus is TextEdit


func _release_text_focus() -> void:
	var focus := get_viewport().gui_get_focus_owner()
	if focus != null:
		focus.release_focus()


func _on_text_focus_entered() -> void:
	_release_movement()


func on_game_view_clicked() -> void:
	_release_text_focus()


func _unhandled_input(event: InputEvent) -> void:
	if not (event is InputEventKey):
		return
	var ke := event as InputEventKey
	if _is_typing():
		return
	var id: int = ke.physical_keycode if ke.physical_keycode != 0 else ke.keycode
	var is_move := MOVE_BY_KEY.has(id) or MOVE_BY_KEY.has(ke.keycode)
	if is_move:
		if ke.pressed:
			if not ke.echo and not _pressed_moves.has(id):
				var dir: Vector2 = MOVE_BY_KEY.get(id, MOVE_BY_KEY.get(ke.keycode, Vector2.ZERO))
				if dir != Vector2.ZERO:
					_pressed_moves[id] = dir
					_sync_movement()
		else:
			if _pressed_moves.erase(id):
				_sync_movement()
		get_viewport().set_input_as_handled()
		return
	if not ke.pressed or ke.echo:
		return
	var action_code: int = ke.physical_keycode if ke.physical_keycode != 0 else ke.keycode
	match action_code:
		KEY_E:
			_on_gather_pressed()
			get_viewport().set_input_as_handled()
		KEY_F:
			_on_attack_pressed()
			get_viewport().set_input_as_handled()
		KEY_R:
			_on_drink_pressed()
			get_viewport().set_input_as_handled()
		KEY_G:
			_on_loot_pressed()
			get_viewport().set_input_as_handled()
		KEY_T:
			_on_refuel_pressed()
			get_viewport().set_input_as_handled()


func _compute_intent() -> Vector2:
	var sum := Vector2.ZERO
	for dir in _pressed_moves.values():
		sum += dir
	sum.x = clampf(sum.x, -1.0, 1.0)
	sum.y = clampf(sum.y, -1.0, 1.0)
	if sum.x != 0.0 and sum.y != 0.0:
		sum = Vector2(signf(sum.x) * SQRT_HALF, signf(sum.y) * SQRT_HALF)
	sum.x = roundf(sum.x * 10000.0) / 10000.0
	sum.y = roundf(sum.y * 10000.0) / 10000.0
	return sum


func _sync_movement() -> void:
	var next := _compute_intent()
	if next == _last_intent:
		return
	if not _joined or _client == null or not _client.is_open():
		return
	_client.send_command("move", {"dx": next.x, "dy": next.y})
	_last_intent = next


func _release_movement() -> void:
	if _pressed_moves.is_empty():
		return
	_pressed_moves.clear()
	_sync_movement()


# ---------------------------------------------------------------------------
# SDK signal handlers
# ---------------------------------------------------------------------------
func _on_state_received(state: Dictionary) -> void:
	if not _joined:
		return
	var events = state.get("events")
	if typeof(events) == TYPE_ARRAY:
		for raw_event in events:
			if typeof(raw_event) == TYPE_DICTIONARY:
				_handle_event(raw_event)
	_update_hud()
	_queue_view_redraw()


func _on_command_result_received(result: Dictionary) -> void:
	if result.get("ok", true) == true:
		return
	var code := str(result.get("error", ""))
	var text: String = COMMAND_ERROR_TEXT.get(code, "操作失败" if code.is_empty() else code)
	var cmd_name := _clean_text(result.get("name", ""), 40)
	if cmd_name.is_empty():
		_append_log("操作失败：%s（%s）" % [text, code])
	else:
		_append_log("操作失败 [%s]：%s（%s）" % [cmd_name, text, code])


func _on_server_error_received(code: String, message: String) -> void:
	var text: String = ERROR_TEXT.get(code, "服务器错误（%s）" % code)
	var detail := _clean_text(message, 200)
	var suffix := (" — " + detail) if not detail.is_empty() else ""
	_append_log("错误 [%s]：%s%s" % [code, text, suffix])
	if code == "invalid_message" or code == "message_too_large" or code == "not_joined":
		_set_connection_ui("error", "协议错误：" + text, "协议错误")


func _on_pong_received(_tick: int, t_value) -> void:
	if _is_num(t_value):
		_last_rtt_ms = maxf(0.0, float(Time.get_ticks_msec()) - _num(t_value))


func _clear_world_cache() -> void:
	_map = {}
	_content_items = {}
	_content_recipes = []


func _queue_view_redraw() -> void:
	if _view != null:
		_view.queue_redraw()


# ---------------------------------------------------------------------------
# Events and log
# ---------------------------------------------------------------------------
func _handle_event(event: Dictionary) -> void:
	var event_name := str(event.get("name", ""))
	var payload = event.get("payload")
	var p: Dictionary = {}
	if typeof(payload) == TYPE_DICTIONARY:
		p = payload
	match event_name:
		"map":
			_handle_map_event(p)
		"content":
			_handle_content_event(p)
		"notice":
			var message := _clean_text(p.get("message", ""), 200)
			if not message.is_empty():
				if p.get("level") == "warn":
					_append_log("提示：" + message)
				else:
					_append_log("通知：" + message)
		"chat":
			var from := _clean_text(p.get("from", "?"), 40)
			var who := "你" if from == _my_key() else (from if not from.is_empty() else "?")
			_append_log(who + "：" + _clean_text(p.get("text", ""), 240))
		"gather":
			var count := maxi(1, int(_num(p.get("count"), 1.0)))
			var item := _item_label(str(p.get("itemId", "")))
			if str(p.get("kind", "")) == "crop":
				if _is_own_id(p.get("entityId")):
					_append_log("收获了 %s ×%d" % [item, count])
				else:
					_append_log("%s 收获了 %s ×%d" % [_entity_display_name(p.get("entityId")), item, count])
			else:
				_append_log("采集：%s 从%s获得 %s ×%d" % [
					_entity_display_name(p.get("entityId")),
					_kind_label(p.get("kind")),
					item,
					count,
				])
		"craft":
			_append_log("制作：%s 制作了 %s" % [
				_entity_display_name(p.get("entityId")),
				_recipe_label(str(p.get("recipeId", ""))),
			])
		"placed":
			_append_log("放置：%s 放置了 %s（%s, %s）" % [
				_entity_display_name(p.get("entityId")),
				_item_label(str(p.get("itemId", ""))),
				_fmt_num(p.get("x")),
				_fmt_num(p.get("y")),
			])
		"drink":
			var thirst_text := ""
			if _is_num(p.get("thirst")):
				thirst_text = "，口渴值 %d" % int(round(_num(p.get("thirst"))))
			_append_log("饮水：%s 喝了水%s" % [_entity_display_name(p.get("entityId")), thirst_text])
		"hit":
			var dmg_text := ""
			if _is_num(p.get("damage")):
				dmg_text = "，造成 %d 点伤害" % int(round(_num(p.get("damage"))))
			_append_log("战斗：%s 命中 %s%s" % [
				_entity_display_name(p.get("by")),
				_entity_display_name(p.get("target")),
				dmg_text,
			])
		"defeated":
			var pos := ""
			if _is_num(p.get("x")) and _is_num(p.get("y")):
				pos = "（%s, %s）" % [_fmt_num(p.get("x")), _fmt_num(p.get("y"))]
			_append_log("击败：%s 击败了 %s%s" % [
				_entity_display_name(p.get("by")),
				_kind_label(p.get("kind")),
				pos,
			])
		"player-died":
			if _is_own_id(p.get("entityId")):
				_append_log("你已倒下，等待重生…")
			else:
				_append_log("%s 倒下了" % _entity_display_name(p.get("entityId")))
		"player-respawned":
			if _is_own_id(p.get("entityId")):
				_append_log("你已重生")
			else:
				_append_log("%s 重生了" % _entity_display_name(p.get("entityId")))
		"resource-respawned":
			_append_log("资源刷新：" + _kind_label(p.get("kind")))
		"weather":
			_append_log("天气转为：" + _weather_label(p.get("kind")))
		"season":
			var season_line := "季节更替：" + _season_label(p.get("name"))
			if _is_num(p.get("day")) and _num(p.get("day")) >= 1.0:
				season_line += "（第 %d 天）" % int(_num(p.get("day")))
			_append_log(season_line)
		"tide":
			_append_log("潮汐变化：" + _tide_label(p.get("level", p.get("tide"))))
		"planted":
			var plant_pos := ""
			if _is_num(p.get("x")) and _is_num(p.get("y")):
				plant_pos = "（%s, %s）" % [_fmt_num(p.get("x")), _fmt_num(p.get("y"))]
			_append_log("种植：%s 种下了作物%s" % [_entity_display_name(p.get("by")), plant_pos])
		"crop-ripe":
			_append_log("一株作物成熟了，可以收获")
		"boars-returned":
			_append_log("新的一天，野猪回到了岛上")
		"rabbits-returned":
			_append_log("新的一天，野兔回到了岛上")
		"fire-out":
			_append_log("一堆篝火熄灭了")
		"item-broken":
			_append_log("物品损坏：%s（%s）" % [
				_item_label(str(p.get("itemId", ""))),
				_entity_display_name(p.get("entityId")),
			])
		"refueled":
			var fuel_text := ""
			if _is_num(p.get("fuelTicks")) and _num(p.get("fuelTicks")) >= 0.0:
				var rate := _current_tick_rate()
				fuel_text = "（剩余约 %s 秒）" % _fmt_num(_num(p.get("fuelTicks")) / rate)
			_append_log("篝火添了柴" + fuel_text)
		"corpse-spawned":
			_append_log("有遗体留在了原地")
		"looted":
			var taken := _event_count(p.get("taken"))
			var remaining := _event_count(p.get("remaining"))
			var loot_line := "搜刮了遗体：获得 %d 件物品" % taken
			if remaining > 0:
				loot_line += "（遗体还剩 %d 件）" % remaining
			_append_log(loot_line)
		"corpse-expired":
			_append_log("遗体消失了")
		_:
			if event_name.is_empty():
				_append_log("收到未知事件")
			else:
				var brief := ""
				if payload != null:
					brief = _clean_text(JSON.stringify(payload), 140)
				_append_log("事件 " + _clean_text(event_name, 40) + (("：" + brief) if not brief.is_empty() else ""))


func _handle_map_event(p: Dictionary) -> void:
	if not _is_num(p.get("width")) or not _is_num(p.get("height")):
		_append_log("收到无效的地图数据，已忽略")
		return
	var map_w := int(_num(p.get("width")))
	var map_h := int(_num(p.get("height")))
	var tiles = p.get("tiles")
	if map_w <= 0 or map_h <= 0 or map_w > 512 or map_h > 512 or typeof(tiles) != TYPE_ARRAY or tiles.size() < map_w * map_h:
		_append_log("收到无效的地图数据，已忽略")
		return
	var biomes: Dictionary = {}
	if typeof(p.get("biomes")) == TYPE_DICTIONARY:
		biomes = p.get("biomes")

	var colors: Array = []
	colors.resize(map_w * map_h)
	var known_biomes := ["water", "sand", "grass", "forest", "rock"]
	for idx in range(map_w * map_h):
		var tile_key := str(int(_num(tiles[idx], 0.0)))
		var biome := ""
		if biomes.has(tile_key) and typeof(biomes[tile_key]) == TYPE_STRING:
			biome = str(biomes[tile_key])
		if biome.is_empty():
			biome = str(TILE_FALLBACK_BIOMES.get(tile_key, "unknown"))
		var base := _biome_color(biome)
		var amount := 0.07 if biome in known_biomes else 0.11
		var delta := (_hash01(idx % map_w, int(idx / map_w)) - 0.5) * amount
		colors[idx] = Color(
			clampf(base.r + delta, 0.0, 1.0),
			clampf(base.g + delta, 0.0, 1.0),
			clampf(base.b + delta * 0.8, 0.0, 1.0)
		)

	var floodable: Dictionary = {}
	var flood_raw = p.get("floodable")
	if typeof(flood_raw) == TYPE_ARRAY:
		for item in flood_raw:
			if _is_num(item):
				floodable[int(_num(item))] = true
			elif typeof(item) == TYPE_STRING and str(item).is_valid_int():
				floodable[int(str(item))] = true
	elif typeof(flood_raw) == TYPE_DICTIONARY:
		for key in flood_raw.keys():
			if _is_num(key):
				floodable[int(_num(key))] = true
			elif typeof(key) == TYPE_STRING and str(key).is_valid_int():
				floodable[int(str(key))] = true

	_map = {
		"width": map_w,
		"height": map_h,
		"tiles": tiles,
		"colors": colors,
		"floodable": floodable,
	}
	_append_log("地图已载入：%d×%d" % [map_w, map_h])


func _handle_content_event(p: Dictionary) -> void:
	var items: Dictionary = {}
	if typeof(p.get("items")) == TYPE_DICTIONARY:
		items = p.get("items")
	var recipes: Array = []
	if typeof(p.get("recipes")) == TYPE_ARRAY:
		for raw_recipe in p.get("recipes"):
			if typeof(raw_recipe) == TYPE_DICTIONARY:
				var rid = raw_recipe.get("id")
				if typeof(rid) == TYPE_STRING and not str(rid).is_empty():
					recipes.append(raw_recipe)
	_content_items = items
	_content_recipes = recipes
	_append_log("内容数据已载入：%d 种物品，%d 条配方" % [items.size(), recipes.size()])


func _append_log(text: String) -> void:
	var line := _clean_text(text, 400)
	if line.is_empty():
		return
	_log_lines.append(line)
	while _log_lines.size() > MAX_LOG_LINES:
		_log_lines.pop_front()
	if _log_label != null:
		_log_label.text = "\n".join(_log_lines)


func _clean_text(value, max_len: int = 0) -> String:
	var s := ""
	if value != null:
		s = str(value)
	var out := ""
	var last_space := false
	for i in range(s.length()):
		var code := s.unicode_at(i)
		if code < 32 or code == 127:
			code = 32
		if code == 32:
			if last_space:
				continue
			last_space = true
		else:
			last_space = false
		out += String.chr(code)
	out = out.strip_edges()
	if max_len > 0 and out.length() > max_len:
		out = out.substr(0, max_len - 1) + "…"
	return out


# ---------------------------------------------------------------------------
# HUD
# ---------------------------------------------------------------------------
func _update_hud() -> void:
	var joined := _joined and _client != null
	var own: Dictionary = {}
	var world: Dictionary = {}
	if joined:
		var own_raw = _client.own_entity()
		if typeof(own_raw) == TYPE_DICTIONARY:
			own = own_raw
		world = _world_entity()

	# World clock / season / weather / tide
	var day_text := "—"
	var time_text := "--:--"
	var phase_text := "—"
	var season_text := "—"
	var weather_text := "—"
	var tide_text := "—"
	if joined and not world.is_empty():
		var clock := _comp(world, "WorldClock")
		if not clock.is_empty():
			if _is_num(clock.get("day")):
				day_text = str(int(_num(clock.get("day"))))
			if _is_num(clock.get("timeOfDay")):
				var tod := fposmod(_num(clock.get("timeOfDay")), 1.0)
				var total_min := int(floor(tod * 24.0 * 60.0))
				time_text = "%02d:%02d" % [int(total_min / 60) % 24, total_min % 60]
			var phase := str(clock.get("phase", ""))
			if phase == "night":
				phase_text = "夜晚"
			elif phase == "day":
				phase_text = "白天"
			elif not phase.is_empty():
				phase_text = _clean_text(phase, 12)
		var season := _comp(world, "Season")
		if not season.is_empty():
			season_text = _season_label(season.get("name"))
		var weather := _comp(world, "Weather")
		if not weather.is_empty():
			weather_text = _weather_label(weather.get("kind"))
		var tide := _comp(world, "Tide")
		if not tide.is_empty():
			tide_text = _tide_label(tide.get("level"))
	if _hud_clock_label != null:
		_hud_clock_label.text = "第 %s 天 %s · 季节：%s · %s" % [day_text, time_text, season_text, phase_text]
	if _hud_weather_label != null:
		_hud_weather_label.text = "天气：" + weather_text
	if _hud_tide_label != null:
		_hud_tide_label.text = "潮汐：" + tide_text
	if _hud_net_label != null:
		if joined:
			var rtt := ""
			if _last_rtt_ms >= 0.0:
				rtt = " · RTT %d ms" % int(round(_last_rtt_ms))
			_hud_net_label.text = "tick %d · %d Hz%s" % [
				_client.current_tick,
				int(round(_current_tick_rate())),
				rtt,
			]
		else:
			_hud_net_label.text = "tick — · — Hz"

	# Own player stats
	var own_id := _client.own_entity_id if _client != null else -1
	var has_own := joined and not own.is_empty()
	var health := _comp(own, "Health")
	var needs := _comp(own, "Needs")
	var status := _comp(own, "Status")
	var player_info := _comp(own, "PlayerInfo")

	if has_own:
		var pname := _clean_text(player_info.get("name", ""), 24)
		if pname.is_empty():
			pname = "实体 #" + str(own_id)
		_player_info_label.text = "角色：%s（#%d）" % [pname, own_id]
	else:
		_player_info_label.text = "等待角色数据…" if joined else "未绑定角色"

	_update_stat_bar(_hp_bar, _hp_val, health.get("current"), health.get("max"))
	_update_stat_bar(_hunger_bar, _hunger_val, needs.get("hunger"), needs.get("maxHunger"))
	_update_stat_bar(_thirst_bar, _thirst_val, needs.get("thirst"), needs.get("maxThirst"))

	var dead := has_own and _is_num(health.get("current")) and _num(health.get("current")) <= 0.0
	var near_fire: bool = status.get("nearFire") == true
	var cold: bool = status.get("cold") == true
	if not has_own:
		_cond_label.text = "状态：—"
		_cond_label.add_theme_color_override("font_color", COL_MUTED)
	elif dead:
		_cond_label.text = "状态：已倒下（等待重生）"
		_cond_label.add_theme_color_override("font_color", COL_ERR)
	elif near_fire:
		_cond_label.text = "状态：温暖（靠近篝火 nearFire）"
		_cond_label.add_theme_color_override("font_color", Color("#fdba74"))
	elif cold:
		_cond_label.text = "状态：寒冷（cold）"
		_cond_label.add_theme_color_override("font_color", Color("#93c5fd"))
	else:
		_cond_label.text = "状态：正常"
		_cond_label.add_theme_color_override("font_color", COL_OK)

	# Equipment and inventory list
	var equip := _comp(own, "Equipment")
	var tool_id := str(equip.get("tool")) if equip.get("tool") != null else ""
	var weapon_id := str(equip.get("weapon")) if equip.get("weapon") != null else ""
	var tool_label := _item_label(tool_id) if not tool_id.is_empty() else "无"
	var weapon_label := _item_label(weapon_id) if not weapon_id.is_empty() else "无"
	_equip_label.text = "装备 — 工具：%s ｜ 武器：%s" % [tool_label, weapon_label]

	if not has_own:
		_inventory_label.text = "等待角色数据…" if joined else "（未加入世界）"
	else:
		var inv := _comp(own, "Inventory")
		var raw_slots: Array = []
		if typeof(inv.get("slots")) == TYPE_ARRAY:
			raw_slots = inv.get("slots")
		var lines: Array[String] = []
		for index in range(8):
			lines.append(_format_inventory_slot(index, raw_slots))
		_inventory_label.text = "\n".join(lines)

	# Action/chat availability
	var can_act := joined
	for button in _action_buttons:
		button.disabled = not can_act
	if _chat_edit != null:
		_chat_edit.editable = can_act
		_chat_edit.modulate = Color(1, 1, 1, 1) if can_act else Color(1, 1, 1, 0.55)
	if _chat_send_button != null:
		_chat_send_button.disabled = not can_act

	# Connection meta
	if joined:
		var own_text := ("#" + str(_client.own_entity_id)) if _client.own_entity_id >= 0 else "未绑定"
		_conn_meta_label.text = "身份 %s · 实体 %s · 会话 %s" % [
			_clean_text(_client.participant_key, 48),
			own_text,
			_short_id(_client.session_id),
		]
	elif _connection_state == "connecting":
		_conn_meta_label.text = "正在连接…"
	else:
		_conn_meta_label.text = "未加入世界"


func _update_stat_bar(bar: ProgressBar, value_label: Label, current, maximum) -> void:
	if bar == null or value_label == null:
		return
	if not _is_num(current) or not _is_num(maximum) or _num(maximum) <= 0.0:
		bar.max_value = 100.0
		bar.value = 0.0
		value_label.text = "—"
		return
	var cur := clampf(_num(current), 0.0, _num(maximum))
	bar.min_value = 0.0
	bar.max_value = _num(maximum)
	bar.value = cur
	value_label.text = "%d / %d" % [int(round(cur)), int(round(_num(maximum)))]


func _format_inventory_slot(index: int, raw_slots: Array) -> String:
	var slot: Dictionary = {}
	if index < raw_slots.size() and typeof(raw_slots[index]) == TYPE_DICTIONARY:
		slot = raw_slots[index]
	var item_id := ""
	if typeof(slot.get("itemId")) == TYPE_STRING:
		item_id = str(slot.get("itemId"))
	var count := int(_num(slot.get("count"), 0.0))
	if item_id.is_empty() or count <= 0:
		return "%d. （空）" % (index + 1)
	var parts: Array[String] = []
	parts.append("%s ×%d" % [_item_label(item_id), count])
	if _is_num(slot.get("durability")):
		parts.append("耐久 %d" % int(round(_num(slot.get("durability")))))
	var spoil_at = slot.get("spoilAtTick")
	if _is_num(spoil_at) and _client != null:
		var remaining_ticks := _num(spoil_at) - float(_client.current_tick)
		if remaining_ticks > 0.0:
			var seconds := int(ceil(remaining_ticks / _current_tick_rate()))
			parts.append("腐坏 %ds" % seconds)
		else:
			parts.append("已腐坏")
	return "%d. %s" % [index + 1, " ".join(parts)]


func _current_tick_rate() -> float:
	if _client != null and _client.tick_rate > 0:
		return float(_client.tick_rate)
	return 20.0


func _my_key() -> String:
	if _client != null and not _client.participant_key.is_empty():
		return _client.participant_key
	if _key_edit != null:
		return _key_edit.text.strip_edges()
	return ""


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------
func _is_num(value) -> bool:
	if typeof(value) == TYPE_INT or typeof(value) == TYPE_FLOAT:
		return is_finite(float(value))
	return false


func _num(value, fallback: float = 0.0) -> float:
	if _is_num(value):
		return float(value)
	return fallback


func _comp(entity: Dictionary, comp_name: String) -> Dictionary:
	var comps = entity.get("components")
	if typeof(comps) != TYPE_DICTIONARY:
		return {}
	var value = comps.get(comp_name)
	if typeof(value) == TYPE_DICTIONARY:
		return value
	return {}


func _has_comp(entity: Dictionary, comp_name: String) -> bool:
	var comps = entity.get("components")
	if typeof(comps) != TYPE_DICTIONARY:
		return false
	return typeof(comps.get(comp_name)) == TYPE_DICTIONARY


func _world_entity() -> Dictionary:
	if _client == null:
		return {}
	for entity in _client.entities.values():
		if typeof(entity) == TYPE_DICTIONARY and str(entity.get("kind", "")) == "world":
			return entity
	return {}


func _is_own_id(raw_id) -> bool:
	if _client == null or _client.own_entity_id < 0 or not _is_num(raw_id):
		return false
	return int(_num(raw_id)) == _client.own_entity_id


func _entity_display_name(raw_id) -> String:
	if not _is_num(raw_id):
		return "未知"
	var entity_id := int(_num(raw_id))
	if _client != null and _client.own_entity_id >= 0 and entity_id == _client.own_entity_id:
		return "你"
	if _client != null and _client.entities.has(entity_id):
		var ent = _client.entities[entity_id]
		if typeof(ent) == TYPE_DICTIONARY:
			var info := _comp(ent, "PlayerInfo")
			var pname := _clean_text(info.get("name", ""), 24)
			if not pname.is_empty():
				return pname
	return "实体#%d" % entity_id


func _entity_kind(entity: Dictionary) -> String:
	return str(entity.get("kind", "unknown"))


func _event_count(value) -> int:
	if _is_num(value):
		return maxi(0, int(floor(_num(value))))
	if typeof(value) == TYPE_ARRAY:
		var total := 0
		for item in value:
			if typeof(item) == TYPE_DICTIONARY and _is_num(item.get("count")):
				total += maxi(0, int(floor(_num(item.get("count")))))
			else:
				total += 1
		return total
	return 0


func _item_label(item_id: String) -> String:
	if _content_items.has(item_id):
		var def = _content_items[item_id]
		if typeof(def) == TYPE_DICTIONARY and typeof(def.get("label")) == TYPE_STRING:
			var label := str(def.get("label"))
			if not label.is_empty():
				return label
	return item_id if not item_id.is_empty() else "未知物品"


func _recipe_label(recipe_id: String) -> String:
	for raw_recipe in _content_recipes:
		if typeof(raw_recipe) == TYPE_DICTIONARY and str(raw_recipe.get("id", "")) == recipe_id:
			var label := str(raw_recipe.get("label", ""))
			if not label.is_empty():
				return label
	return recipe_id if not recipe_id.is_empty() else "未知配方"


func _kind_label(kind) -> String:
	var key := str(kind)
	if KIND_LABELS.has(key):
		return str(KIND_LABELS[key])
	return _clean_text(key, 16) if not key.is_empty() else "未知"


func _season_label(season) -> String:
	var key := str(season)
	if SEASON_LABELS.has(key):
		return str(SEASON_LABELS[key])
	return _clean_text(key, 12) if not key.is_empty() else "—"


func _weather_label(weather) -> String:
	var key := str(weather)
	if WEATHER_LABELS.has(key):
		return str(WEATHER_LABELS[key])
	return _clean_text(key, 12) if not key.is_empty() else "—"


func _tide_label(tide) -> String:
	var key := str(tide)
	if TIDE_LABELS.has(key):
		return str(TIDE_LABELS[key])
	return _clean_text(key, 12) if not key.is_empty() else "—"


func _short_id(session_id: String) -> String:
	if session_id.is_empty():
		return "—"
	if session_id.length() > 14:
		return session_id.substr(0, 10) + "…"
	return session_id


func _fmt_num(value) -> String:
	if not _is_num(value):
		return "—"
	var rounded := snappedf(_num(value), 0.01)
	if is_equal_approx(rounded, roundf(rounded)):
		return str(int(roundf(rounded)))
	return str(rounded)


func _hash01(a: int, b: int) -> float:
	return float(absi(hash(Vector2i(a, b))) % 10000) / 10000.0


func _biome_color(biome: String) -> Color:
	match biome:
		"water":
			return COL_WATER
		"sand":
			return Color("#dec88e")
		"grass":
			return Color("#64a05e")
		"forest":
			return Color("#2e6e4a")
		"rock":
			return Color("#82868e")
		_:
			return Color("#6e6482")


func _is_high_tide() -> bool:
	if _client == null:
		return false
	var tide := _comp(_world_entity(), "Tide")
	return str(tide.get("level", "")) == "high"


func _is_night() -> bool:
	if _client == null:
		return false
	var clock := _comp(_world_entity(), "WorldClock")
	return str(clock.get("phase", "")) == "night"


func _camera_position() -> Vector2:
	if _client != null and _joined:
		var own = _client.own_entity()
		if typeof(own) == TYPE_DICTIONARY:
			var tr = own.get("transform")
			if typeof(tr) == TYPE_DICTIONARY and _is_num(tr.get("x")) and _is_num(tr.get("y")):
				return Vector2(_num(tr.get("x")), _num(tr.get("y")))
	if not _map.is_empty():
		return Vector2(float(_map.get("width", 32)) * 0.5, float(_map.get("height", 32)) * 0.5)
	return Vector2(32.0, 32.0)


# ---------------------------------------------------------------------------
# Canvas rendering
# ---------------------------------------------------------------------------
func advance_view_animation(delta: float) -> void:
	_anim_time += delta


func draw_game_view(canvas: CanvasItem, view_size: Vector2) -> void:
	var w := view_size.x
	var h := view_size.y
	if w <= 0.0 or h <= 0.0:
		return
	canvas.draw_rect(Rect2(0.0, 0.0, w, h), COL_BG)

	if not _joined or _client == null:
		var title := "正在连接…" if _connection_state == "connecting" else "未连接"
		var subtitle := "在右侧输入服务器地址并点击「连接」加入生存岛"
		if _connection_state == "connecting":
			subtitle = "等待服务器握手…"
		_draw_placeholder(canvas, view_size, title, subtitle)
		return

	if _map.is_empty():
		_draw_placeholder(canvas, view_size, "等待地图数据…", "连接并加入世界后，这里会显示岛屿地图与实体")
		_draw_control_hint(canvas, view_size)
		return

	var map_w := int(_map.get("width", 0))
	var map_h := int(_map.get("height", 0))
	var colors: Array = _map.get("colors", [])
	var floodable: Dictionary = _map.get("floodable", {})
	var cam := _camera_position()
	var half := view_size * 0.5
	var tide_high := _is_high_tide()

	var tx0 := maxi(0, int(floor(cam.x - half.x / TILE_SIZE)))
	var tx1 := mini(map_w - 1, int(floor(cam.x + half.x / TILE_SIZE)))
	var ty0 := maxi(0, int(floor(cam.y - half.y / TILE_SIZE)))
	var ty1 := mini(map_h - 1, int(floor(cam.y + half.y / TILE_SIZE)))
	for ty in range(ty0, ty1 + 1):
		var py := half.y + (float(ty) - cam.y) * TILE_SIZE
		for tx in range(tx0, tx1 + 1):
			var px := half.x + (float(tx) - cam.x) * TILE_SIZE
			var idx := ty * map_w + tx
			var tile_color: Color = COL_WATER
			if idx >= 0 and idx < colors.size():
				tile_color = colors[idx]
			if tide_high and floodable.has(idx):
				tile_color = COL_WATER_HIGH
			canvas.draw_rect(Rect2(px - 0.4, py - 0.4, TILE_SIZE + 0.8, TILE_SIZE + 0.8), tile_color)

	if _is_night():
		canvas.draw_rect(Rect2(0.0, 0.0, w, h), Color(0.04, 0.07, 0.2, 0.32))

	# Entities, excluding global "world" and non-spatial entities.
	var draw_list: Array = []
	for entity in _client.entities.values():
		if typeof(entity) != TYPE_DICTIONARY:
			continue
		if _entity_kind(entity) == "world":
			continue
		var tr = entity.get("transform")
		if typeof(tr) != TYPE_DICTIONARY or not _is_num(tr.get("x")) or not _is_num(tr.get("y")):
			continue
		var ex := half.x + (_num(tr.get("x")) - cam.x) * TILE_SIZE
		var ey := half.y + (_num(tr.get("y")) - cam.y) * TILE_SIZE
		if ex < -60.0 or ey < -60.0 or ex > w + 60.0 or ey > h + 60.0:
			continue
		draw_list.append(entity)
	draw_list.sort_custom(_entity_less)
	for entity in draw_list:
		var tr: Dictionary = entity.get("transform")
		var pos := Vector2(half.x + (_num(tr.get("x")) - cam.x) * TILE_SIZE, half.y + (_num(tr.get("y")) - cam.y) * TILE_SIZE)
		_draw_entity(canvas, entity, pos, _anim_time)

	_draw_season_overlay(canvas, view_size, _anim_time)
	_draw_weather_overlay(canvas, view_size)
	_draw_control_hint(canvas, view_size)
	if _own_is_dead():
		_draw_dead_overlay(canvas, view_size)


func _entity_layer(entity: Dictionary) -> int:
	var kind := _entity_kind(entity)
	if kind == "player":
		return 3
	if kind == "boar" or kind == "wolf" or kind == "rabbit":
		return 2
	return 1


func _entity_less(a: Dictionary, b: Dictionary) -> bool:
	var la := _entity_layer(a)
	var lb := _entity_layer(b)
	if la != lb:
		return la < lb
	var ta: Dictionary = a.get("transform")
	var tb: Dictionary = b.get("transform")
	var ya := _num(ta.get("y"))
	var yb := _num(tb.get("y"))
	if ya != yb:
		return ya < yb
	return int(_num(a.get("id"), 0.0)) < int(_num(b.get("id"), 0.0))


func _draw_placeholder(canvas: CanvasItem, view_size: Vector2, title: String, subtitle: String) -> void:
	_draw_centered_text(canvas, title, view_size * 0.5 + Vector2(0.0, -12.0), 18, Color(0.84, 0.88, 0.94), true)
	_draw_centered_text(canvas, subtitle, view_size * 0.5 + Vector2(0.0, 16.0), 12, Color(0.58, 0.66, 0.78, 0.95), false)


func _draw_centered_text(canvas: CanvasItem, text: String, center: Vector2, font_size: int, color: Color, outline: bool) -> void:
	if text.is_empty():
		return
	var font: Font = get_theme_default_font()
	var width := font.get_string_size(text, HORIZONTAL_ALIGNMENT_LEFT, -1.0, font_size).x
	var pos := Vector2(center.x - width * 0.5, center.y + font_size * 0.35)
	if outline:
		canvas.draw_string_outline(font, pos, text, HORIZONTAL_ALIGNMENT_LEFT, -1.0, font_size, 4, Color(0.02, 0.04, 0.08, 0.85))
	canvas.draw_string(font, pos, text, HORIZONTAL_ALIGNMENT_LEFT, -1.0, font_size, color)


func _draw_label(canvas: CanvasItem, text: String, center_x: float, baseline_y: float, color: Color, font_size: int = 10) -> void:
	var clipped := text
	if clipped.length() > 18:
		clipped = clipped.substr(0, 17) + "…"
	if clipped.is_empty():
		return
	var font: Font = get_theme_default_font()
	var width := font.get_string_size(clipped, HORIZONTAL_ALIGNMENT_LEFT, -1.0, font_size).x
	var pos := Vector2(center_x - width * 0.5, baseline_y)
	canvas.draw_string_outline(font, pos, clipped, HORIZONTAL_ALIGNMENT_LEFT, -1.0, font_size, 3, COL_LABEL_OUTLINE)
	canvas.draw_string(font, pos, clipped, HORIZONTAL_ALIGNMENT_LEFT, -1.0, font_size, color)


func _draw_control_hint(canvas: CanvasItem, view_size: Vector2) -> void:
	var text := "WASD / 方向键 移动 · E 采集 · F 攻击 · R 喝水 · G 搜刮 · T 添柴 · 输入框聚焦时不触发快捷键"
	var font: Font = get_theme_default_font()
	var pos := Vector2(12.0, view_size.y - 10.0)
	canvas.draw_string_outline(font, pos, text, HORIZONTAL_ALIGNMENT_LEFT, -1.0, 11, 3, Color(0.02, 0.04, 0.08, 0.75))
	canvas.draw_string(font, pos, text, HORIZONTAL_ALIGNMENT_LEFT, -1.0, 11, Color(0.8, 0.86, 0.94, 0.78))


func _draw_dead_overlay(canvas: CanvasItem, view_size: Vector2) -> void:
	canvas.draw_rect(Rect2(0.0, 0.0, view_size.x, view_size.y), Color(0.14, 0.03, 0.05, 0.55))
	var center := view_size * 0.5
	_draw_centered_text(canvas, "你已倒下，等待重生…", center + Vector2(0.0, -8.0), 24, Color("#fecaca"), true)
	_draw_centered_text(canvas, "重生后将回到出生点并恢复状态", center + Vector2(0.0, 20.0), 12, Color("#cbd5e1"), false)


func _own_is_dead() -> bool:
	if _client == null or not _joined:
		return false
	var own = _client.own_entity()
	if typeof(own) != TYPE_DICTIONARY:
		return false
	var health := _comp(own, "Health")
	return _is_num(health.get("current")) and _num(health.get("current")) <= 0.0


func _draw_entity(canvas: CanvasItem, entity: Dictionary, pos: Vector2, time: float) -> void:
	var kind := _entity_kind(entity)
	var entity_id := int(_num(entity.get("id"), -1.0))
	var own := _client != null and entity_id == _client.own_entity_id
	var r := TILE_SIZE * 0.34
	match kind:
		"player":
			_draw_player_shape(canvas, pos, own, r)
		"boar", "wolf":
			_draw_enemy_shape(canvas, pos, kind, r)
		"rabbit":
			_draw_rabbit_shape(canvas, pos)
		"corpse":
			_draw_corpse_shape(canvas, pos, r)
		"tree", "stone", "driftwood", "berry_bush":
			_draw_resource_shape(canvas, entity, pos, kind, r)
		"crop":
			_draw_crop_shape(canvas, entity, pos, r)
		"campfire":
			_draw_campfire_shape(canvas, entity, pos, time, r)
		_:
			_draw_unknown_shape(canvas, pos, r)
	_draw_bars_and_label(canvas, entity, pos, kind, entity_id, own)


func _draw_player_shape(canvas: CanvasItem, pos: Vector2, own: bool, r: float) -> void:
	canvas.draw_circle(pos + Vector2(0.0, r * 0.8), r * 0.9, Color(0.0, 0.0, 0.0, 0.24))
	if own:
		canvas.draw_circle(pos, r * 2.4, Color(0.98, 0.75, 0.14, 0.15))
		canvas.draw_circle(pos, r * 1.6, Color(0.98, 0.75, 0.14, 0.22))
	var body := COL_PLAYER_OWN if own else COL_PLAYER_OTHER
	var ring := COL_PLAYER_OWN_RING if own else COL_PLAYER_OTHER_RING
	canvas.draw_circle(pos, r, body)
	canvas.draw_arc(pos, r, 0.0, TAU, 24, ring, 2.0, true)
	var hi := Color(1.0, 0.98, 0.92, 0.78) if own else Color(0.88, 0.95, 0.99, 0.72)
	canvas.draw_circle(pos + Vector2(-r * 0.28, -r * 0.3), r * 0.32, hi)


func _draw_enemy_shape(canvas: CanvasItem, pos: Vector2, kind: String, r: float) -> void:
	canvas.draw_circle(pos + Vector2(0.0, r * 0.85), r * 0.9, Color(0.0, 0.0, 0.0, 0.24))
	var boar := kind == "boar"
	var ear_color := COL_BOAR_EAR if boar else COL_WOLF_EAR
	var body := COL_BOAR_BODY if boar else COL_WOLF_BODY
	var outline := COL_BOAR_OUTLINE if boar else COL_WOLF_OUTLINE
	# Ears
	canvas.draw_colored_polygon(PackedVector2Array([
		pos + Vector2(-r * 0.72, -r * 0.5),
		pos + Vector2(-r * 0.86, -r * 1.12),
		pos + Vector2(-r * 0.24, -r * 0.78),
	]), ear_color)
	canvas.draw_colored_polygon(PackedVector2Array([
		pos + Vector2(r * 0.72, -r * 0.5),
		pos + Vector2(r * 0.86, -r * 1.12),
		pos + Vector2(r * 0.24, -r * 0.78),
	]), ear_color)
	# Body
	canvas.draw_circle(pos, r, body)
	canvas.draw_arc(pos, r, 0.0, TAU, 24, outline, 2.0, true)
	if boar:
		canvas.draw_circle(pos + Vector2(0.0, r * 0.28), r * 0.48, COL_BOAR_SNOUT)
		canvas.draw_circle(pos + Vector2(-r * 0.18, r * 0.26), 1.4, Color("#3b2412"))
		canvas.draw_circle(pos + Vector2(r * 0.18, r * 0.26), 1.4, Color("#3b2412"))
		canvas.draw_circle(pos + Vector2(-r * 0.42, -r * 0.22), 1.5, Color("#3b2412"))
		canvas.draw_circle(pos + Vector2(r * 0.42, -r * 0.22), 1.5, Color("#3b2412"))
	else:
		canvas.draw_circle(pos + Vector2(0.0, r * 0.3), r * 0.38, COL_WOLF_MUZZLE)
		canvas.draw_circle(pos + Vector2(-r * 0.36, -r * 0.18), 1.7, COL_WOLF_EYE)
		canvas.draw_circle(pos + Vector2(r * 0.36, -r * 0.18), 1.7, COL_WOLF_EYE)
		canvas.draw_circle(pos + Vector2(0.0, r * 0.62), 1.7, COL_EYE_DARK)


func _draw_rabbit_shape(canvas: CanvasItem, pos: Vector2) -> void:
	var r := TILE_SIZE * 0.26
	canvas.draw_circle(pos + Vector2(0.0, r * 0.9), r * 1.05, Color(0.0, 0.0, 0.0, 0.22))
	# Ears
	canvas.draw_circle(pos + Vector2(-r * 0.32, -r * 0.92), r * 0.22, COL_RABBIT_BODY)
	canvas.draw_circle(pos + Vector2(-r * 0.38, -r * 1.15), r * 0.26, COL_RABBIT_BODY)
	canvas.draw_circle(pos + Vector2(-r * 0.32, -r * 0.9), r * 0.09, COL_RABBIT_PINK)
	canvas.draw_circle(pos + Vector2(r * 0.22, -r * 0.98), r * 0.22, COL_RABBIT_BODY)
	canvas.draw_circle(pos + Vector2(r * 0.3, -r * 1.2), r * 0.26, COL_RABBIT_BODY)
	canvas.draw_circle(pos + Vector2(r * 0.24, -r * 0.96), r * 0.09, COL_RABBIT_PINK)
	# Body, head, tail
	canvas.draw_circle(pos + Vector2(-r * 0.08, r * 0.18), r * 0.86, COL_RABBIT_BODY)
	canvas.draw_arc(pos + Vector2(-r * 0.08, r * 0.18), r * 0.86, 0.0, TAU, 20, COL_RABBIT_OUTLINE, 1.2, true)
	canvas.draw_circle(pos + Vector2(r * 0.52, -r * 0.26), r * 0.55, COL_RABBIT_HEAD)
	canvas.draw_arc(pos + Vector2(r * 0.52, -r * 0.26), r * 0.55, 0.0, TAU, 20, COL_RABBIT_OUTLINE, 1.2, true)
	canvas.draw_circle(pos + Vector2(-r * 1.02, r * 0.02), r * 0.28, COL_RABBIT_BODY)
	canvas.draw_circle(pos + Vector2(r * 0.72, -r * 0.36), maxf(1.2, r * 0.12), COL_EYE_DARK)
	canvas.draw_circle(pos + Vector2(r * 1.02, -r * 0.18), maxf(1.0, r * 0.1), COL_RABBIT_NOSE)


func _draw_resource_shape(canvas: CanvasItem, entity: Dictionary, pos: Vector2, kind: String, r: float) -> void:
	var rn := _comp(entity, "ResourceNode")
	var remaining := _num(rn.get("remaining"), 1.0) if _is_num(rn.get("remaining")) else -1.0
	var depleted := remaining >= 0.0 and remaining <= 0.0
	var alpha := 0.36 if depleted else 1.0
	if not depleted:
		canvas.draw_circle(pos + Vector2(0.0, r * 0.85), r * 0.9, Color(0.0, 0.0, 0.0, 0.22))
	match kind:
		"tree":
			canvas.draw_rect(Rect2(pos.x - r * 0.16, pos.y + r * 0.05, r * 0.32, r * 0.75), Color(COL_TRUNK, alpha))
			canvas.draw_circle(pos, r * 0.86, Color(COL_TREE_CANOPY, alpha))
			canvas.draw_circle(pos + Vector2(-r * 0.22, -r * 0.32), r * 0.52, Color(COL_TREE_LIGHT, alpha))
			canvas.draw_circle(pos + Vector2(-r * 0.34, -r * 0.44), r * 0.22, Color(COL_TREE_HI, alpha))
			canvas.draw_arc(pos, r * 0.86, 0.0, TAU, 20, Color(COL_TREE_OUTLINE, alpha), 1.3, true)
		"stone":
			canvas.draw_colored_polygon(PackedVector2Array([
				pos + Vector2(-r * 0.82, r * 0.45),
				pos + Vector2(-r * 0.62, -r * 0.32),
				pos + Vector2(-r * 0.1, -r * 0.72),
				pos + Vector2(r * 0.55, -r * 0.45),
				pos + Vector2(r * 0.82, r * 0.3),
				pos + Vector2(r * 0.35, r * 0.62),
				pos + Vector2(-r * 0.4, r * 0.62),
			]), Color(COL_STONE, alpha))
			canvas.draw_line(pos + Vector2(-r * 0.5, -r * 0.26), pos + Vector2(-r * 0.06, -r * 0.52), Color(1.0, 1.0, 1.0, 0.55 * alpha), 1.4, true)
			canvas.draw_line(pos + Vector2(-r * 0.06, -r * 0.52), pos + Vector2(r * 0.3, -r * 0.34), Color(1.0, 1.0, 1.0, 0.55 * alpha), 1.4, true)
			var stone_outline := Color(COL_STONE_OUTLINE, alpha)
			canvas.draw_polyline(PackedVector2Array([
				pos + Vector2(-r * 0.82, r * 0.45),
				pos + Vector2(-r * 0.62, -r * 0.32),
				pos + Vector2(-r * 0.1, -r * 0.72),
				pos + Vector2(r * 0.55, -r * 0.45),
				pos + Vector2(r * 0.82, r * 0.3),
				pos + Vector2(r * 0.35, r * 0.62),
				pos + Vector2(-r * 0.4, r * 0.62),
				pos + Vector2(-r * 0.82, r * 0.45),
			]), stone_outline, 1.5, true)
		"driftwood":
			canvas.draw_line(pos + Vector2(-r * 0.72, r * 0.25), pos + Vector2(r * 0.72, -r * 0.22), Color(COL_DRIFT_DARK, alpha), r * 0.62, true)
			canvas.draw_line(pos + Vector2(-r * 0.68, r * 0.22), pos + Vector2(r * 0.68, -r * 0.24), Color(COL_DRIFT_MID, alpha), r * 0.4, true)
			canvas.draw_line(pos + Vector2(r * 0.08, -r * 0.02), pos + Vector2(r * 0.34, -r * 0.58), Color(COL_DRIFT_BRANCH, alpha), 2.0, true)
			canvas.draw_circle(pos + Vector2(r * 0.72, -r * 0.23), r * 0.2, Color(COL_DRIFT_END, alpha))
		"berry_bush":
			canvas.draw_circle(pos, r * 0.82, Color(COL_BUSH, alpha))
			canvas.draw_circle(pos + Vector2(-r * 0.24, -r * 0.26), r * 0.44, Color(COL_BUSH_LIGHT, alpha))
			canvas.draw_arc(pos, r * 0.82, 0.0, TAU, 20, Color(0.03, 0.14, 0.09, 0.6 * alpha), 1.3, true)
			var berries := [Vector2(-0.38, 0.16), Vector2(0.3, 0.3), Vector2(0.14, -0.32), Vector2(-0.06, 0.44)]
			for b in berries:
				canvas.draw_circle(pos + b * r, maxf(1.8, r * 0.17), Color(COL_BERRY, alpha))
	if remaining >= 0.0:
		var py := pos.y + r + 8.0
		if remaining <= 0.0:
			canvas.draw_arc(Vector2(pos.x, py), 2.6, 0.0, TAU, 12, Color(0.97, 0.98, 0.99, 0.5), 1.4, true)
		elif remaining <= 6.0:
			var pips := maxi(1, int(floor(remaining)))
			var gap := 5.0
			var start_x := pos.x - float(pips - 1) * gap * 0.5
			for pi in range(pips):
				canvas.draw_circle(Vector2(start_x + float(pi) * gap, py), 2.0, COL_LABEL_TEXT)
				canvas.draw_arc(Vector2(start_x + float(pi) * gap, py), 2.0, 0.0, TAU, 10, COL_LABEL_OUTLINE, 1.0, true)
		else:
			_draw_label(canvas, "×%d" % int(floor(remaining)), pos.x, py + 4.0, COL_LABEL_TEXT, 10)


func _draw_campfire_shape(canvas: CanvasItem, entity: Dictionary, pos: Vector2, time: float, r: float) -> void:
	var cf := _comp(entity, "Campfire")
	var lit: bool = cf.get("lit") == true
	var entity_id := _num(entity.get("id"), 0.0)
	canvas.draw_circle(pos + Vector2(0.0, r * 0.78), r * 0.9, Color(0.0, 0.0, 0.0, 0.22))
	if lit:
		var flick := 0.88 + 0.12 * sin(time * 5.0 + entity_id * 1.7)
		canvas.draw_circle(pos, TILE_SIZE * 1.45, Color(1.0, 0.5, 0.12, 0.12))
		canvas.draw_circle(pos, TILE_SIZE * 0.95, Color(1.0, 0.62, 0.2, 0.16))
		var log_color := COL_FIRE_LOG
		canvas.draw_line(pos + Vector2(-r * 0.72, r * 0.55), pos + Vector2(r * 0.56, r * 0.08), log_color, r * 0.36, true)
		canvas.draw_line(pos + Vector2(r * 0.72, r * 0.55), pos + Vector2(-r * 0.56, r * 0.08), log_color, r * 0.36, true)
		var fh := r * (1.15 + 0.28 * flick)
		canvas.draw_colored_polygon(PackedVector2Array([
			pos + Vector2(0.0, -fh),
			pos + Vector2(r * 0.66, -r * 0.18),
			pos + Vector2(r * 0.36, r * 0.2),
			pos + Vector2(0.0, r * 0.42),
			pos + Vector2(-r * 0.36, r * 0.2),
			pos + Vector2(-r * 0.66, -r * 0.18),
		]), COL_FIRE_OUTER)
		canvas.draw_colored_polygon(PackedVector2Array([
			pos + Vector2(0.0, -fh * 0.6),
			pos + Vector2(r * 0.34, -r * 0.1),
			pos + Vector2(r * 0.17, r * 0.18),
			pos + Vector2(0.0, r * 0.3),
			pos + Vector2(-r * 0.17, r * 0.18),
			pos + Vector2(-r * 0.34, -r * 0.1),
		]), COL_FIRE_INNER)
	else:
		canvas.draw_line(pos + Vector2(-r * 0.72, r * 0.55), pos + Vector2(r * 0.56, r * 0.08), COL_FIRE_LOG_OUT, r * 0.36, true)
		canvas.draw_line(pos + Vector2(r * 0.72, r * 0.55), pos + Vector2(-r * 0.56, r * 0.08), COL_FIRE_LOG_OUT, r * 0.36, true)
		canvas.draw_circle(pos + Vector2(0.0, r * 0.42), r * 0.55, COL_ASH)
		canvas.draw_arc(pos + Vector2(0.0, r * 0.42), r * 0.55, 0.0, TAU, 16, Color(0.12, 0.14, 0.17), 1.2, true)
		canvas.draw_circle(pos + Vector2(-r * 0.24, r * 0.36), r * 0.12, COL_ASH_LIGHT)
		canvas.draw_circle(pos + Vector2(r * 0.26, r * 0.46), r * 0.1, COL_ASH_LIGHT)
		canvas.draw_circle(pos + Vector2(0.02, r * 0.56), r * 0.08, COL_ASH_LIGHT)


func _draw_crop_shape(canvas: CanvasItem, entity: Dictionary, pos: Vector2, r: float) -> void:
	var crop := _comp(entity, "Crop")
	var growth := maxf(0.0, _num(crop.get("growth"), 0.0))
	var ready: bool = crop.get("ready") == true or growth >= CROP_MATURE_GROWTH
	var progress := 1.0 if ready else clampf(growth / CROP_MATURE_GROWTH, 0.0, 1.0)
	canvas.draw_circle(pos + Vector2(0.0, r * 0.55), r * 0.9, Color(0.0, 0.0, 0.0, 0.22))
	if ready:
		canvas.draw_circle(pos, r * 1.55, Color(0.98, 0.8, 0.08, 0.2))
	# Soil mound
	canvas.draw_circle(pos + Vector2(0.0, r * 0.42), r * 0.72, COL_CROP_SOIL_READY if ready else COL_CROP_SOIL)
	canvas.draw_arc(pos + Vector2(0.0, r * 0.42), r * 0.72, 0.0, TAU, 16, Color("#3b2c1e"), 1.2, true)
	# Stem and leaves
	var stem_h := r * (0.35 + progress * 0.95)
	var base := pos + Vector2(0.0, r * 0.36)
	var top := base + Vector2(0.0, -stem_h)
	canvas.draw_line(base, top, Color("#4d7c0f") if ready else COL_CROP_STEM, maxf(1.6, r * 0.16), true)
	var leaf_color := COL_CROP_READY if ready else COL_CROP_LEAF
	var leaf_scale := 0.32 + progress * 0.38
	canvas.draw_circle(base + Vector2(-r * leaf_scale * 0.72, -stem_h * 0.62), r * leaf_scale * 0.5, leaf_color)
	canvas.draw_circle(base + Vector2(r * leaf_scale * 0.72, -stem_h * 0.52), r * leaf_scale * 0.5, leaf_color)
	if ready:
		var dots := [Vector2(-0.42, -0.12), Vector2(0.38, -0.2), Vector2(0.06, -0.44)]
		for d in dots:
			canvas.draw_circle(pos + d * r, maxf(2.0, r * 0.2), COL_CROP_GOLD)
			canvas.draw_arc(pos + d * r, maxf(2.0, r * 0.2), 0.0, TAU, 10, Color(0.47, 0.21, 0.06, 0.85), 1.0, true)
	elif progress > 0.55:
		canvas.draw_circle(top, maxf(1.5, r * 0.14), COL_BERRY)


func _draw_corpse_shape(canvas: CanvasItem, pos: Vector2, r: float) -> void:
	canvas.draw_circle(pos + Vector2(0.0, r * 0.95), r * 1.05, Color(0.0, 0.0, 0.0, 0.24))
	canvas.draw_circle(pos + Vector2(0.0, r * 0.6), r * 0.95, Color("#4b5563"))
	canvas.draw_rect(Rect2(pos.x - r * 0.52, pos.y - r * 0.25, r * 1.04, r * 0.85), COL_CORPSE_STONE)
	canvas.draw_circle(pos + Vector2(0.0, -r * 0.25), r * 0.52, COL_CORPSE_STONE)
	canvas.draw_line(pos + Vector2(-r * 0.52, pos.y + r * 0.6), pos + Vector2(-r * 0.52, pos.y - r * 0.25), COL_CORPSE_OUTLINE, 1.5, true)
	canvas.draw_line(pos + Vector2(r * 0.52, pos.y + r * 0.6), pos + Vector2(r * 0.52, pos.y - r * 0.25), COL_CORPSE_OUTLINE, 1.5, true)
	canvas.draw_arc(pos + Vector2(0.0, -r * 0.25), r * 0.52, PI, TAU, 14, COL_CORPSE_OUTLINE, 1.5, true)
	# Engraved cross
	canvas.draw_line(pos + Vector2(0.0, -r * 0.38), pos + Vector2(0.0, r * 0.32), COL_CORPSE_ENGRAVE, maxf(1.6, r * 0.16), true)
	canvas.draw_line(pos + Vector2(-r * 0.24, -r * 0.1), pos + Vector2(r * 0.24, -r * 0.1), COL_CORPSE_ENGRAVE, maxf(1.6, r * 0.16), true)


func _draw_unknown_shape(canvas: CanvasItem, pos: Vector2, r: float) -> void:
	var rr := r * 0.78
	canvas.draw_colored_polygon(PackedVector2Array([
		pos + Vector2(0.0, -rr),
		pos + Vector2(rr, 0.0),
		pos + Vector2(0.0, rr),
		pos + Vector2(-rr, 0.0),
	]), COL_UNKNOWN)
	canvas.draw_polyline(PackedVector2Array([
		pos + Vector2(0.0, -rr),
		pos + Vector2(rr, 0.0),
		pos + Vector2(0.0, rr),
		pos + Vector2(-rr, 0.0),
		pos + Vector2(0.0, -rr),
	]), Color(0.12, 0.08, 0.24, 0.8), 1.5, true)


func _draw_bars_and_label(canvas: CanvasItem, entity: Dictionary, pos: Vector2, kind: String, entity_id: int, own: bool) -> void:
	var bar_w := 24.0
	var bar_h := 4.0
	var bar_x := pos.x - bar_w * 0.5
	var bar_y := pos.y - TILE_SIZE * 0.95
	var has_bar := false

	# Health bar for any entity carrying Health.
	if _has_comp(entity, "Health"):
		var health := _comp(entity, "Health")
		if _is_num(health.get("current")) and _is_num(health.get("max")) and _num(health.get("max")) > 0.0:
			var ratio := clampf(_num(health.get("current")) / _num(health.get("max")), 0.0, 1.0)
			var color := Color("#22c55e")
			if ratio <= 0.25:
				color = COL_ERR
			elif ratio <= 0.5:
				color = COL_WARN
			_draw_bar(canvas, bar_x, bar_y, bar_w, bar_h, ratio, color)
			bar_y -= bar_h + 3.0
			has_bar = true

	# Campfire fuel bar.
	if kind == "campfire":
		var cf := _comp(entity, "Campfire")
		if _is_num(cf.get("fuelTicks")) and _is_num(cf.get("maxFuelTicks")) and _num(cf.get("maxFuelTicks")) > 0.0:
			var fuel_ratio := clampf(_num(cf.get("fuelTicks")) / _num(cf.get("maxFuelTicks")), 0.0, 1.0)
			var fuel_color := Color("#64748b")
			if cf.get("lit") == true:
				fuel_color = Color("#fb923c") if fuel_ratio > 0.25 else COL_WARN
			_draw_bar(canvas, bar_x, bar_y, bar_w, bar_h, fuel_ratio, fuel_color)
			bar_y -= bar_h + 3.0
			has_bar = true

	# Crop growth bar.
	if kind == "crop":
		var crop := _comp(entity, "Crop")
		if _is_num(crop.get("growth")):
			var growth := maxf(0.0, _num(crop.get("growth")))
			var ready: bool = crop.get("ready") == true or growth >= CROP_MATURE_GROWTH
			var crop_ratio := 1.0 if ready else clampf(growth / CROP_MATURE_GROWTH, 0.0, 1.0)
			_draw_bar(canvas, bar_x, bar_y, bar_w, bar_h, crop_ratio, COL_CROP_GOLD if ready else COL_CROP_READY)
			bar_y -= bar_h + 3.0
			has_bar = true

	var label := ""
	var label_color := COL_LABEL_TEXT
	match kind:
		"player":
			var info := _comp(entity, "PlayerInfo")
			var pname := _clean_text(info.get("name", ""), 24)
			if pname.is_empty():
				pname = "玩家#" + str(entity_id)
			label = (pname + "（你）") if own else pname
			label_color = Color("#fde68a") if own else Color("#e0f2fe")
		"boar":
			label = "野猪"
			label_color = Color("#fde3c4")
		"wolf":
			label = "狼"
			label_color = Color("#fecaca")
		"rabbit":
			label = "野兔"
			label_color = Color("#f5f5f4")
		"corpse":
			var corpse := _comp(entity, "Corpse")
			var cname := _clean_text(corpse.get("name", ""), 14)
			if cname.is_empty():
				cname = "未知"
			var item_count := 0
			if typeof(corpse.get("items")) == TYPE_ARRAY:
				for item in corpse.get("items"):
					if typeof(item) == TYPE_DICTIONARY and typeof(item.get("itemId")) == TYPE_STRING and _is_num(item.get("count")):
						item_count += maxi(1, int(_num(item.get("count"))))
			label = cname + "的遗体" + (" ×%d" % item_count if item_count > 0 else "（空）")
			label_color = Color("#e5e7eb")
		"campfire":
			var cf_label := _comp(entity, "Campfire")
			var lit: bool = cf_label.get("lit") == true
			label = "篝火" if lit else "熄灭"
			label_color = Color("#fed7aa") if lit else Color("#94a3b8")
		"crop":
			var crop_label := _comp(entity, "Crop")
			var crop_growth := _num(crop_label.get("growth"), 0.0)
			var ready: bool = crop_label.get("ready") == true or crop_growth >= CROP_MATURE_GROWTH
			label = "作物（可收获）" if ready else "作物"
			label_color = Color("#fde68a") if ready else Color("#bbf7d0")
		"tree":
			label = "树"
			label_color = Color("#bbf7d0")
		"stone":
			label = "岩石"
			label_color = Color("#e2e8f0")
		"driftwood":
			label = "浮木"
			label_color = Color("#fed7aa")
		"berry_bush":
			label = "浆果丛"
			label_color = Color("#fbcfe8")
		_:
			label = _kind_label(kind)
			label_color = Color("#ddd6fe")
	if not label.is_empty():
		var label_y := (bar_y - 3.0) if has_bar else (pos.y - TILE_SIZE * 0.62)
		_draw_label(canvas, label, pos.x, label_y, label_color, 10)


func _draw_bar(canvas: CanvasItem, x: float, y: float, w: float, h: float, ratio: float, color: Color) -> void:
	canvas.draw_rect(Rect2(x - 1.0, y - 1.0, w + 2.0, h + 2.0), COL_BAR_BG)
	var fill_w := w * clampf(ratio, 0.0, 1.0)
	if fill_w > 0.0:
		canvas.draw_rect(Rect2(x, y, fill_w, h), color)


func _draw_season_overlay(canvas: CanvasItem, view_size: Vector2, time: float) -> void:
	if _client == null:
		return
	var season := str(_comp(_world_entity(), "Season").get("name", ""))
	if season == "autumn":
		canvas.draw_rect(Rect2(Vector2.ZERO, view_size), Color(0.96, 0.62, 0.04, 0.07))
	elif season == "winter":
		canvas.draw_rect(Rect2(Vector2.ZERO, view_size), Color(0.73, 0.86, 1.0, 0.1))
		var weather := str(_comp(_world_entity(), "Weather").get("kind", ""))
		if weather != "rain" and weather != "storm":
			var count := 48
			for i in range(count):
				var rx := _hash01(i + 101, 211)
				var ry := _hash01(i + 101, 307)
				var speed := 0.025 + float((i * 7) % 16) * 0.0022
				var drift := sin(time * 1.1 + float(i) * 1.7) * 7.0
				var y := fposmod(ry * (view_size.y + 24.0) + time * 60.0 * speed, view_size.y + 24.0) - 12.0
				var x := rx * (view_size.x + 24.0) - 12.0 + drift
				var radius := 1.0 + float((i * 3) % 4) * 0.35
				canvas.draw_circle(Vector2(x, y), radius, Color(0.95, 0.96, 0.98, 0.8))


func _draw_weather_overlay(canvas: CanvasItem, view_size: Vector2) -> void:
	if _client == null:
		return
	var weather := str(_comp(_world_entity(), "Weather").get("kind", ""))
	if weather == "overcast":
		canvas.draw_rect(Rect2(Vector2.ZERO, view_size), Color(0.58, 0.64, 0.72, 0.12))
		return
	if weather != "rain" and weather != "storm":
		return
	var storm := weather == "storm"
	canvas.draw_rect(Rect2(Vector2.ZERO, view_size), Color(0.06, 0.11, 0.2, 0.36) if storm else Color(0.18, 0.29, 0.42, 0.2))
	var count := 90 if storm else 55
	var slant := 0.42 if storm else 0.28
	var speed := 420.0 if storm else 300.0
	var span_y := view_size.y + 60.0
	var x_spread := view_size.x + span_y * slant + 60.0
	var x_min := -span_y * slant - 20.0
	var rain_color := Color(0.78, 0.86, 0.96, 0.34) if storm else Color(0.75, 0.85, 0.96, 0.28)
	for i in range(count):
		var rx := _hash01(i + 1, 17)
		var ry := _hash01(i + 1, 53)
		var streak_len := (14.0 if storm else 9.0) + float(i % 7) * (2.0 if storm else 1.2)
		var y := fposmod(ry * span_y + _anim_time * speed * (0.8 + float(i % 5) * 0.08), span_y) - 30.0
		var x := x_min + rx * x_spread + y * slant
		canvas.draw_line(Vector2(x, y), Vector2(x + streak_len * slant, y + streak_len), rain_color, 1.2 if storm else 1.0, true)

