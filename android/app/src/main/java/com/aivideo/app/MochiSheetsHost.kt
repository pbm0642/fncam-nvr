package com.aivideo.app

import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import ui.feice.mochi.basic.MochiButton
import ui.feice.mochi.basic.MochiButtonStyle
import ui.feice.mochi.basic.MochiSheet
import ui.feice.mochi.basic.MochiSheetContent
import ui.feice.mochi.basic.MochiSheetHeader
import ui.feice.mochi.basic.MochiSwitch
import ui.feice.mochi.basic.Text
import ui.feice.mochi.basic.rememberMochiSheetState
import ui.feice.mochi.icons.MochiLucideIcon
import ui.feice.mochi.ios.MochiIosTheme
import ui.feice.mochi.list.MochiListRow
import ui.feice.mochi.list.MochiListSection

enum class MochiSheetType {
    NONE,
    MENU,
    SPEED,
    LAYOUT,
    CAMERA_PICKER,
    RECORDINGS,
    EVENTS
}

class MochiOverlayController {
    var activeSheet by mutableStateOf(MochiSheetType.NONE)
    var triggerSeq by mutableIntStateOf(0)

    var currentHost by mutableStateOf("")
    var currentUser by mutableStateOf("")
    var savedAccounts by mutableStateOf<List<SavedAccount>>(emptyList())

    var currentSpeed by mutableStateOf(1.0f)
    var layoutMode by mutableStateOf(GridLayoutMode.GRID_1X2)
    var showInfoBar by mutableStateOf(true)
    var keepAspectRatio by mutableStateOf(true)

    var allDevices by mutableStateOf<List<DeviceItem>>(emptyList())
    var selectedDeviceIds by mutableStateOf<Set<Int>>(emptySet())

    var selectedDate by mutableStateOf("")
    var recordings by mutableStateOf<List<RecordingItem>>(emptyList())
    var recordingsDownloadMode by mutableStateOf(false)
    var events by mutableStateOf<List<EventItem>>(emptyList())

    fun open(type: MochiSheetType) {
        activeSheet = type
        triggerSeq++
    }
}

@Composable
fun MochiMultiViewOverlay(
    controller: MochiOverlayController,
    onSwitchAccount: (SavedAccount) -> Unit,
    onOpenWebAdmin: () -> Unit,
    onLogout: () -> Unit,
    onSelectSpeed: (Float) -> Unit,
    onSelectLayout: (GridLayoutMode) -> Unit,
    onToggleInfoBar: (Boolean) -> Unit,
    onToggleAspectRatio: (Boolean) -> Unit,
    onDownloadActiveRecording: () -> Unit,
    onToggleCameraVisible: (Int, Boolean) -> Unit,
    onSelectRecording: (RecordingItem, Boolean) -> Unit,
    onSelectEvent: (EventItem) -> Unit,
    onPickDate: () -> Unit
) {
    MochiIosTheme(
        isDark = true,
        pureBlackDark = false,
        glass = true
    ) {
        val sheetState = rememberMochiSheetState()

        LaunchedEffect(controller.triggerSeq) {
            if (controller.activeSheet != MochiSheetType.NONE) {
                sheetState.show()
            }
        }

        MochiSheet(state = sheetState) {
            when (controller.activeSheet) {
                MochiSheetType.MENU -> {
                    MochiSheetHeader(title = "FnCam NVR")
                    MochiSheetContent {
                        androidx.compose.foundation.layout.Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .verticalScroll(rememberScrollState())
                                .padding(bottom = 16.dp)
                        ) {
                            MochiListSection(header = "当前连接") {
                                MochiListRow(
                                    title = controller.currentHost.ifBlank { "未连接" },
                                    subtitle = "账号：${controller.currentUser}",
                                    leading = { MochiLucideIcon("server", size = 18.dp, tint = Color(0xFF3B82F6)) }
                                )
                            }

                            Spacer(Modifier.height(14.dp))

                            MochiListSection(header = "快捷功能") {
                                MochiListRow(
                                    title = "摄像机显示选择",
                                    chevron = true,
                                    leading = { MochiLucideIcon("video", size = 18.dp) },
                                    onClick = { controller.open(MochiSheetType.CAMERA_PICKER) }
                                )
                                MochiListRow(
                                    title = "录像文件列表",
                                    subtitle = controller.selectedDate,
                                    chevron = true,
                                    leading = { MochiLucideIcon("folder", size = 18.dp) },
                                    onClick = {
                                        controller.recordingsDownloadMode = false
                                        controller.open(MochiSheetType.RECORDINGS)
                                    }
                                )
                                MochiListRow(
                                    title = "移动侦测事件",
                                    subtitle = "${controller.events.size} 条",
                                    chevron = true,
                                    leading = { MochiLucideIcon("bell", size = 18.dp) },
                                    onClick = { controller.open(MochiSheetType.EVENTS) }
                                )
                                MochiListRow(
                                    title = "网页完整控制台",
                                    chevron = true,
                                    leading = { MochiLucideIcon("globe", size = 18.dp) },
                                    onClick = {
                                        sheetState.dismiss()
                                        onOpenWebAdmin()
                                    }
                                )
                            }

                            if (controller.savedAccounts.isNotEmpty()) {
                                Spacer(Modifier.height(14.dp))
                                MochiListSection(header = "快速切换服务器（内网 / 外网）") {
                                    controller.savedAccounts.forEach { acc ->
                                        val isCurrent = acc.displayHost().equals(controller.currentHost, ignoreCase = true) &&
                                            acc.username == controller.currentUser
                                        MochiListRow(
                                            title = acc.displayHost(),
                                            subtitle = "${acc.username} · ${if (acc.useHttps) "HTTPS" else "HTTP"}",
                                            trailing = if (isCurrent) {
                                                { MochiLucideIcon("check", size = 18.dp, tint = Color(0xFF3B82F6)) }
                                            } else null,
                                            onClick = {
                                                sheetState.dismiss()
                                                if (!isCurrent) onSwitchAccount(acc)
                                            }
                                        )
                                    }
                                }
                            }

                            Spacer(Modifier.height(18.dp))

                            MochiButton(
                                onClick = {
                                    sheetState.dismiss()
                                    onLogout()
                                },
                                style = MochiButtonStyle.Tonal,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(46.dp)
                            ) {
                                Text("退出登录", color = Color(0xFFF87171))
                            }
                        }
                    }
                }

                MochiSheetType.SPEED -> {
                    MochiSheetHeader(title = "播放速度")
                    MochiSheetContent {
                        val speeds = listOf(
                            0.25f to "0.25x 极慢",
                            0.5f to "0.5x 慢放",
                            1.0f to "1.0x 正常",
                            1.5f to "1.5x",
                            2.0f to "2.0x",
                            3.0f to "3.0x",
                            5.0f to "5.0x",
                            8.0f to "MAX (8.0x)"
                        )
                        MochiListSection {
                            speeds.forEach { (speed, label) ->
                                val selected = kotlin.math.abs(controller.currentSpeed - speed) < 0.01f
                                MochiListRow(
                                    title = label,
                                    trailing = if (selected) {
                                        { MochiLucideIcon("check", size = 18.dp, tint = Color(0xFF3B82F6)) }
                                    } else null,
                                    onClick = {
                                        sheetState.dismiss()
                                        onSelectSpeed(speed)
                                    }
                                )
                            }
                        }
                    }
                }

                MochiSheetType.LAYOUT -> {
                    MochiSheetHeader(title = "布局与画面设置")
                    MochiSheetContent {
                        androidx.compose.foundation.layout.Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .verticalScroll(rememberScrollState())
                                .padding(bottom = 16.dp)
                        ) {
                            val layouts = listOf(
                                GridLayoutMode.GRID_1X2 to "2 画面 (1×2)",
                                GridLayoutMode.GRID_1X3 to "3 画面 (1×3)",
                                GridLayoutMode.GRID_2X2 to "4 画面 (2×2)",
                                GridLayoutMode.GRID_2X3 to "6 画面 (2×3)"
                            )
                            MochiListSection(header = "多画面网格") {
                                layouts.forEach { (mode, label) ->
                                    val selected = controller.layoutMode == mode
                                    MochiListRow(
                                        title = label,
                                        trailing = if (selected) {
                                            { MochiLucideIcon("check", size = 18.dp, tint = Color(0xFF3B82F6)) }
                                        } else null,
                                        onClick = {
                                            sheetState.dismiss()
                                            onSelectLayout(mode)
                                        }
                                    )
                                }
                            }

                            Spacer(Modifier.height(14.dp))

                            MochiListSection(header = "显示与操作") {
                                MochiListRow(
                                    title = "显示摄像机名称栏",
                                    trailing = {
                                        MochiSwitch(
                                            checked = controller.showInfoBar,
                                            onCheckedChange = {
                                                controller.showInfoBar = it
                                                onToggleInfoBar(it)
                                            }
                                        )
                                    }
                                )
                                MochiListRow(
                                    title = "固定 16:9 画面比例",
                                    trailing = {
                                        MochiSwitch(
                                            checked = controller.keepAspectRatio,
                                            onCheckedChange = {
                                                controller.keepAspectRatio = it
                                                onToggleAspectRatio(it)
                                            }
                                        )
                                    }
                                )
                                MochiListRow(
                                    title = "选择显示的摄像机",
                                    chevron = true,
                                    onClick = { controller.open(MochiSheetType.CAMERA_PICKER) }
                                )
                                MochiListRow(
                                    title = "下载当前回放录像",
                                    chevron = true,
                                    onClick = {
                                        sheetState.dismiss()
                                        onDownloadActiveRecording()
                                    }
                                )
                            }
                        }
                    }
                }

                MochiSheetType.CAMERA_PICKER -> {
                    MochiSheetHeader(title = "选择显示的摄像机")
                    MochiSheetContent {
                        MochiListSection {
                            controller.allDevices.forEach { dev ->
                                val checked = dev.id in controller.selectedDeviceIds
                                MochiListRow(
                                    title = dev.name,
                                    subtitle = if (dev.status == "online") "在线" else "离线",
                                    trailing = {
                                        MochiSwitch(
                                            checked = checked,
                                            onCheckedChange = { isChecked ->
                                                onToggleCameraVisible(dev.id, isChecked)
                                            }
                                        )
                                    }
                                )
                            }
                        }
                    }
                }

                MochiSheetType.RECORDINGS -> {
                    MochiSheetHeader(title = if (controller.recordingsDownloadMode) "下载录像 (${controller.selectedDate})" else "录像列表 (${controller.selectedDate})")
                    MochiSheetContent {
                        androidx.compose.foundation.layout.Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .verticalScroll(rememberScrollState())
                                .padding(bottom = 16.dp)
                        ) {
                            MochiButton(
                                onClick = {
                                    sheetState.dismiss()
                                    onPickDate()
                                },
                                style = MochiButtonStyle.Tonal,
                                modifier = Modifier.fillMaxWidth()
                            ) {
                                Text("切换日期")
                            }
                            Spacer(Modifier.height(12.dp))
                            if (controller.recordings.isEmpty()) {
                                MochiListSection {
                                    MochiListRow(title = "${controller.selectedDate} 暂无录像")
                                }
                            } else {
                                MochiListSection {
                                    controller.recordings.reversed().take(80).forEach { rec ->
                                        val timeStr = if (rec.startedAt.length >= 19) rec.startedAt.substring(11, 19) else rec.startedAt
                                        MochiListRow(
                                            title = "${rec.deviceName} · $timeStr",
                                            subtitle = "${if (rec.type == "motion") "移动侦测" else "连续录像"} · ${rec.duration}秒 · ${rec.sizeText}",
                                            chevron = true,
                                            onClick = {
                                                sheetState.dismiss()
                                                onSelectRecording(rec, controller.recordingsDownloadMode)
                                            }
                                        )
                                    }
                                }
                            }
                        }
                    }
                }

                MochiSheetType.EVENTS -> {
                    MochiSheetHeader(title = "移动侦测事件 (${controller.selectedDate})")
                    MochiSheetContent {
                        androidx.compose.foundation.layout.Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .verticalScroll(rememberScrollState())
                                .padding(bottom = 16.dp)
                        ) {
                            MochiButton(
                                onClick = {
                                    sheetState.dismiss()
                                    onPickDate()
                                },
                                style = MochiButtonStyle.Tonal,
                                modifier = Modifier.fillMaxWidth()
                            ) {
                                Text("切换日期")
                            }
                            Spacer(Modifier.height(12.dp))
                            if (controller.events.isEmpty()) {
                                MochiListSection {
                                    MochiListRow(title = "${controller.selectedDate} 暂无移动侦测事件")
                                }
                            } else {
                                MochiListSection {
                                    controller.events.take(80).forEach { ev ->
                                        MochiListRow(
                                            title = "${ev.deviceName} · ${ev.typeName}",
                                            subtitle = ev.createdAt,
                                            chevron = true,
                                            onClick = {
                                                sheetState.dismiss()
                                                onSelectEvent(ev)
                                            }
                                        )
                                    }
                                }
                            }
                        }
                    }
                }

                MochiSheetType.NONE -> Unit
            }
        }
    }
}
