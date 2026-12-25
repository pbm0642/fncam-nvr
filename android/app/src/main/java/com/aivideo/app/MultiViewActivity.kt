package com.aivideo.app

import android.app.DatePickerDialog
import android.app.DownloadManager
import android.app.PendingIntent
import android.app.PictureInPictureParams
import android.app.RemoteAction
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.Icon
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.util.Rational
import android.view.Gravity
import android.view.LayoutInflater
import android.view.View
import android.view.WindowManager
import android.widget.GridLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.annotation.OptIn
import androidx.annotation.RequiresApi
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.compose.ui.platform.ComposeView
import androidx.core.content.ContextCompat
import androidx.core.view.GravityCompat
import androidx.drawerlayout.widget.DrawerLayout
import androidx.lifecycle.lifecycleScope
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.ui.AspectRatioFrameLayout
import androidx.media3.ui.PlayerView
import com.google.android.material.bottomsheet.BottomSheetDialog
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale

class MultiViewActivity : AppCompatActivity() {

    private data class CameraSlot(
        val device: DeviceItem,
        val rootView: View,
        val tvName: TextView,
        val playerView: PlayerView,
        val llPlaceholder: View,
        val ivNoVideo: ImageView,
        val tvStatus: TextView,
        val tvBadge: TextView,
        val player: ExoPlayer,
        var liveStreamKey: String = "",
        var currentRecording: RecordingItem? = null
    )

    private lateinit var drawerLayout: DrawerLayout
    private lateinit var topBar: View
    private lateinit var cameraGrid: GridLayout
    private lateinit var timelinePanel: View
    private lateinit var timelineRuler: TimelineRulerView
    private lateinit var tvPageIndicator: TextView
    private lateinit var tvCurrentTime: TextView
    private lateinit var btnPlayPause: ImageView
    private lateinit var btnSpeed: TextView
    private lateinit var btnLive: TextView
    private lateinit var btnNextEvent: View
    private lateinit var btnForward10: View
    private lateinit var ivBottomAspect: ImageView
    private lateinit var tvDrawerUser: TextView
    private lateinit var tvDrawerHost: TextView
    private lateinit var llSavedServers: LinearLayout

    private lateinit var currentAccount: SavedAccount
    private var currentToken: String = ""
    private var ignoreSsl: Boolean = true

    private var allDevices: List<DeviceItem> = emptyList()
    private var visibleDevices: List<DeviceItem> = emptyList()
    private var currentPage: Int = 0
    private var layoutMode: GridLayoutMode = GridLayoutMode.GRID_1X2
    private var showInfoBar: Boolean = true
    private var keepAspectRatio: Boolean = true
    private var singleFullscreenDeviceId: Int? = null
    private var isInPip: Boolean = false
    private var prePipFullscreenDeviceId: Int? = null
    private var pipCameraIndex: Int = 0
    private var isPipMuted: Boolean = true

    private val pipReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            when (intent?.action) {
                ACTION_PIP_PREV -> switchPipCamera(-1)
                ACTION_PIP_NEXT -> switchPipCamera(+1)
                ACTION_PIP_MUTE -> togglePipMute()
            }
        }
    }

    private val slots = mutableListOf<CameraSlot>()
    private var focusedDeviceId: Int? = null

    private var selectedDate: String = SimpleDateFormat("yyyy-MM-dd", Locale.getDefault()).format(Date())
    private var allRecordings: List<RecordingItem> = emptyList()
    private var allEvents: List<EventItem> = emptyList()

    private var isLiveMode: Boolean = true
    private var isPaused: Boolean = false
    private var playbackSpeed: Float = 1.0f
    private var currentEpochSec: Long = System.currentTimeMillis() / 1000L
    private var lastBackPressMs: Long = 0L
    private var tickerJob: Job? = null
    private val mochiOverlay = MochiOverlayController()

    private val timeOnlyFormat = SimpleDateFormat("HH:mm:ss", Locale.getDefault())
    private val dateTimeBubbleFormat = SimpleDateFormat("MM/dd HH:mm:ss", Locale.getDefault())
    private val dateOnlyFormat = SimpleDateFormat("yyyy-MM-dd", Locale.getDefault())

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val account = SessionPrefs.getCurrentAccount(this)
        val token = SessionPrefs.getToken(this)
        if (account == null || token.isBlank()) {
            redirectToLogin(true)
            return
        }
        currentAccount = account
        currentToken = token
        ignoreSsl = SessionPrefs.isIgnoreSsl(this)
        layoutMode = SessionPrefs.getLayoutMode(this)
        showInfoBar = SessionPrefs.isShowInfoBar(this)
        keepAspectRatio = SessionPrefs.isKeepAspectRatio(this)

        if (SessionPrefs.isKeepScreenOn(this)) {
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }

        setContentView(R.layout.activity_multi_view)
        bindViews()
        setupTopBar()
        setupTimelineControls()
        setupDrawer()
        setupMochiOverlay()
        setupBackNavigation()
        registerPipReceiver()
        updateLiveButtonStates()

        loadInitialData()
        startTicker()
    }

    private fun registerPipReceiver() {
        val filter = IntentFilter().apply {
            addAction(ACTION_PIP_PREV)
            addAction(ACTION_PIP_NEXT)
            addAction(ACTION_PIP_MUTE)
        }
        ContextCompat.registerReceiver(this, pipReceiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
    }

    private fun bindViews() {
        drawerLayout = findViewById(R.id.drawerLayout)
        topBar = findViewById(R.id.topBar)
        cameraGrid = findViewById(R.id.cameraGrid)
        timelinePanel = findViewById(R.id.timelinePanel)
        timelineRuler = findViewById(R.id.timelineRuler)
        tvPageIndicator = findViewById(R.id.tvPageIndicator)
        tvCurrentTime = findViewById(R.id.tvCurrentTime)
        btnPlayPause = findViewById(R.id.btnPlayPause)
        btnSpeed = findViewById(R.id.btnSpeed)
        btnLive = findViewById(R.id.btnLive)
        btnNextEvent = findViewById(R.id.btnNextEvent)
        btnForward10 = findViewById(R.id.btnForward10)
        ivBottomAspect = findViewById(R.id.ivBottomAspect)
        tvDrawerUser = findViewById(R.id.tvDrawerUser)
        tvDrawerHost = findViewById(R.id.tvDrawerHost)
        llSavedServers = findViewById(R.id.llSavedServers)
    }

    private fun setupMochiOverlay() {
        findViewById<ComposeView>(R.id.mochiOverlayCompose).setContent {
            MochiMultiViewOverlay(
                controller = mochiOverlay,
                onSwitchAccount = { acc -> switchToSavedAccount(acc) },
                onOpenWebAdmin = {
                    val intent = Intent(this, WebViewerActivity::class.java).apply {
                        putExtra(WebViewerActivity.EXTRA_URL, currentAccount.normalizedBaseUrl())
                    }
                    startActivity(intent)
                },
                onLogout = {
                    SessionPrefs.clearToken(this)
                    redirectToLogin(true)
                },
                onSelectSpeed = { speed ->
                    playbackSpeed = speed
                    btnSpeed.text = if (speed >= 8.0f) "MAX" else "${speed}x"
                    if (!isLiveMode) {
                        slots.forEach { it.player.playbackParameters = PlaybackParameters(playbackSpeed) }
                    }
                },
                onSelectLayout = { mode ->
                    layoutMode = mode
                    singleFullscreenDeviceId = null
                    currentPage = 0
                    SessionPrefs.setLayoutMode(this, mode)
                    rebuildGridAndPlay()
                },
                onToggleInfoBar = { enabled ->
                    showInfoBar = enabled
                    SessionPrefs.setShowInfoBar(this, enabled)
                    slots.forEach { it.tvName.visibility = if (enabled) View.VISIBLE else View.GONE }
                },
                onToggleAspectRatio = { enabled ->
                    keepAspectRatio = enabled
                    SessionPrefs.setKeepAspectRatio(this, enabled)
                    ivBottomAspect.alpha = if (enabled) 1.0f else 0.45f
                    val mode = if (enabled) AspectRatioFrameLayout.RESIZE_MODE_FIT else AspectRatioFrameLayout.RESIZE_MODE_FILL
                    slots.forEach { it.playerView.resizeMode = mode }
                },
                onDownloadActiveRecording = { downloadActiveRecording() },
                onToggleCameraVisible = { devId, checked ->
                    val nextIds = visibleDevices.map { it.id }.toMutableSet()
                    if (checked) nextIds.add(devId) else nextIds.remove(devId)
                    if (nextIds.isEmpty()) {
                        Toast.makeText(this, "请至少保留一路摄像机", Toast.LENGTH_SHORT).show()
                    } else {
                        SessionPrefs.setSelectedDeviceIds(this, nextIds.toList())
                        mochiOverlay.selectedDeviceIds = nextIds
                        applySelectedDevices()
                        singleFullscreenDeviceId = null
                        currentPage = 0
                        rebuildGridAndPlay()
                    }
                },
                onSelectRecording = { rec, downloadMode ->
                    if (downloadMode) {
                        enqueueRecordingDownload(rec)
                    } else {
                        focusedDeviceId = rec.deviceId
                        currentEpochSec = rec.startEpochSec
                        timelineRuler.setCurrentEpochSec(currentEpochSec)
                        updateTimeBubble(currentEpochSec)
                        seekAllToEpoch(currentEpochSec)
                    }
                },
                onSelectEvent = { ev ->
                    focusedDeviceId = ev.deviceId
                    currentEpochSec = ev.epochSec
                    timelineRuler.setCurrentEpochSec(currentEpochSec)
                    updateTimeBubble(currentEpochSec)
                    seekAllToEpoch(currentEpochSec)
                },
                onPickDate = { showDatePicker() }
            )
        }
    }

    private fun syncMochiOverlayState() {
        mochiOverlay.currentHost = currentAccount.displayHost()
        mochiOverlay.currentUser = currentAccount.username
        mochiOverlay.savedAccounts = SessionPrefs.getHistory(this)
        mochiOverlay.currentSpeed = playbackSpeed
        mochiOverlay.layoutMode = layoutMode
        mochiOverlay.showInfoBar = showInfoBar
        mochiOverlay.keepAspectRatio = keepAspectRatio
        mochiOverlay.allDevices = allDevices
        mochiOverlay.selectedDeviceIds = visibleDevices.map { it.id }.toSet()
        mochiOverlay.selectedDate = selectedDate
        mochiOverlay.recordings = allRecordings
        mochiOverlay.events = allEvents
    }

    private fun setupTopBar() {
        findViewById<View>(R.id.btnDrawer).setOnClickListener {
            syncMochiOverlayState()
            mochiOverlay.open(MochiSheetType.MENU)
        }

        // 系统浮动小窗（画中画 PiP）
        findViewById<View>(R.id.btnPageSwitch).setOnClickListener {
            enterPipMode()
        }

        // 点击页码可翻页
        tvPageIndicator.setOnClickListener {
            val totalPages = totalPageCount()
            if (totalPages > 1) {
                currentPage = (currentPage + 1) % totalPages
                singleFullscreenDeviceId = null
                rebuildGridAndPlay()
            }
        }

        findViewById<View>(R.id.btnToggleTimeline).setOnClickListener {
            timelinePanel.visibility =
                if (timelinePanel.visibility == View.VISIBLE) View.GONE else View.VISIBLE
        }

        findViewById<View>(R.id.btnMoreMenu).setOnClickListener {
            syncMochiOverlayState()
            mochiOverlay.open(MochiSheetType.LAYOUT)
        }
    }

    private fun setupTimelineControls() {
        timelineRuler.onZoomChanged = { }
        timelineRuler.onScrubbing = { epochSec ->
            currentEpochSec = epochSec
            updateTimeBubble(epochSec)
        }
        timelineRuler.onScrubFinished = { epochSec ->
            currentEpochSec = epochSec
            updateTimeBubble(epochSec)
            val nowSec = System.currentTimeMillis() / 1000L
            if (nowSec - epochSec <= 5) {
                switchToLive()
            } else {
                seekAllToEpoch(epochSec)
            }
        }

        btnPlayPause.setOnClickListener {
            isPaused = !isPaused
            btnPlayPause.setImageResource(if (isPaused) R.drawable.ic_ds_play else R.drawable.ic_ds_pause)
            slots.forEach { slot ->
                if (isPaused) slot.player.pause() else slot.player.play()
            }
        }

        btnSpeed.setOnClickListener {
            syncMochiOverlayState()
            mochiOverlay.open(MochiSheetType.SPEED)
        }

        tvCurrentTime.setOnClickListener { showDatePicker() }
        findViewById<View>(R.id.btnPickDate).setOnClickListener { showDatePicker() }
        btnLive.setOnClickListener { switchToLive() }

        findViewById<View>(R.id.btnPrevEvent).setOnClickListener { jumpEvent(previous = true) }
        findViewById<View>(R.id.btnNextEvent).setOnClickListener { jumpEvent(previous = false) }
        findViewById<View>(R.id.btnRewind10).setOnClickListener {
            val target = (currentEpochSec - 10).coerceAtLeast(0)
            currentEpochSec = target
            timelineRuler.animateToEpochSec(target) { updateTimeBubble(it) }
            seekAllToEpoch(target)
        }
        findViewById<View>(R.id.btnForward10).setOnClickListener {
            val nowSec = System.currentTimeMillis() / 1000L
            val target = (currentEpochSec + 10).coerceAtMost(nowSec)
            currentEpochSec = target
            timelineRuler.animateToEpochSec(target) { updateTimeBubble(it) }
            if (nowSec - target <= 3) switchToLive() else seekAllToEpoch(target)
        }
        findViewById<View>(R.id.btnZoomIn).setOnClickListener {
            timelineRuler.zoomIn()
        }
        findViewById<View>(R.id.btnZoomOut).setOnClickListener {
            timelineRuler.zoomOut()
        }
        findViewById<View>(R.id.btnBottomPlayback).setOnClickListener {
            syncMochiOverlayState()
            mochiOverlay.recordingsDownloadMode = false
            mochiOverlay.open(MochiSheetType.RECORDINGS)
        }
        ivBottomAspect.alpha = if (keepAspectRatio) 1.0f else 0.45f
        findViewById<View>(R.id.btnBottomAspect).setOnClickListener {
            keepAspectRatio = !keepAspectRatio
            SessionPrefs.setKeepAspectRatio(this, keepAspectRatio)
            ivBottomAspect.alpha = if (keepAspectRatio) 1.0f else 0.45f
            val mode = if (keepAspectRatio) {
                AspectRatioFrameLayout.RESIZE_MODE_FIT
            } else {
                AspectRatioFrameLayout.RESIZE_MODE_FILL
            }
            slots.forEach { it.playerView.resizeMode = mode }
            Toast.makeText(this, if (keepAspectRatio) "已开启固定纵横比" else "已切换铺满画面", Toast.LENGTH_SHORT).show()
        }
        findViewById<View>(R.id.btnBottomEdit).setOnClickListener {
            syncMochiOverlayState()
            mochiOverlay.open(MochiSheetType.CAMERA_PICKER)
        }
    }

    private fun setupDrawer() {
        tvDrawerUser.text = currentAccount.username
        tvDrawerHost.text = currentAccount.displayHost()

        findViewById<View>(R.id.btnDrawerLogout).setOnClickListener {
            drawerLayout.closeDrawer(GravityCompat.START)
            SessionPrefs.clearToken(this)
            redirectToLogin(true)
        }

        findViewById<View>(R.id.navMultiView).setOnClickListener {
            drawerLayout.closeDrawer(GravityCompat.START)
        }

        findViewById<View>(R.id.navCameras).setOnClickListener {
            drawerLayout.closeDrawer(GravityCompat.START)
            showCamerasDialog()
        }

        findViewById<View>(R.id.navRecordings).setOnClickListener {
            drawerLayout.closeDrawer(GravityCompat.START)
            showRecordingsDialog()
        }

        findViewById<View>(R.id.navEvents).setOnClickListener {
            drawerLayout.closeDrawer(GravityCompat.START)
            showEventsDialog()
        }

        findViewById<View>(R.id.navWebAdmin).setOnClickListener {
            drawerLayout.closeDrawer(GravityCompat.START)
            val intent = Intent(this, WebViewerActivity::class.java).apply {
                putExtra(WebViewerActivity.EXTRA_URL, currentAccount.normalizedBaseUrl())
            }
            startActivity(intent)
        }

        renderDrawerServers()
    }

    private fun renderDrawerServers() {
        llSavedServers.removeAllViews()
        val history = SessionPrefs.getHistory(this)
        for (acc in history) {
            val isCurrent = acc.displayHost().equals(currentAccount.displayHost(), ignoreCase = true) &&
                acc.username == currentAccount.username

            val row = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(44, 24, 36, 24)
            }

            val col = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            }

            val tvHost = TextView(this).apply {
                text = acc.displayHost()
                setTextColor(Color.parseColor(if (isCurrent) "#FFFFFF" else "#CBD5E1"))
                textSize = 15f
                maxLines = 1
            }

            val tvUser = TextView(this).apply {
                text = acc.username
                setTextColor(Color.parseColor("#94A3B8"))
                textSize = 12f
                maxLines = 1
            }

            col.addView(tvHost)
            col.addView(tvUser)
            row.addView(col)

            if (isCurrent) {
                val tvCheck = TextView(this).apply {
                    text = "✓"
                    setTextColor(Color.parseColor("#1E88E5"))
                    textSize = 18f
                }
                row.addView(tvCheck)
            }

            row.setOnClickListener {
                drawerLayout.closeDrawer(GravityCompat.START)
                if (!isCurrent) {
                    switchToSavedAccount(acc)
                }
            }

            llSavedServers.addView(row)
        }
    }

    private fun switchToSavedAccount(target: SavedAccount) {
        if (target.password.isBlank()) {
            SessionPrefs.saveSession(this, target, "", false)
            redirectToLogin(true)
            return
        }
        Toast.makeText(this, "正在切换到 ${target.displayHost()}...", Toast.LENGTH_SHORT).show()
        lifecycleScope.launch {
            try {
                val result = ApiClient.login(
                    baseUrl = target.normalizedBaseUrl(),
                    username = target.username,
                    password = target.password,
                    ignoreSsl = ignoreSsl
                )
                SessionPrefs.saveSession(
                    context = this@MultiViewActivity,
                    account = target,
                    token = result.token,
                    rememberLogin = true
                )
                currentAccount = target
                currentToken = result.token
                tvDrawerUser.text = target.username
                tvDrawerHost.text = target.displayHost()
                currentPage = 0
                singleFullscreenDeviceId = null
                loadInitialData()
            } catch (e: Exception) {
                Toast.makeText(
                    this@MultiViewActivity,
                    "切换失败: ${e.message}",
                    Toast.LENGTH_LONG
                ).show()
            }
        }
    }

    private fun loadInitialData() {
        lifecycleScope.launch {
            try {
                allDevices = ApiClient.getDevices(
                    baseUrl = currentAccount.normalizedBaseUrl(),
                    token = currentToken,
                    ignoreSsl = ignoreSsl
                )
                applySelectedDevices()
                rebuildGridAndPlay()
                refreshTimelineDataForDate(selectedDate)
            } catch (e: ApiException) {
                if (e.httpCode == 401) {
                    Toast.makeText(this@MultiViewActivity, "登录已过期，请重新登录", Toast.LENGTH_SHORT).show()
                    SessionPrefs.clearToken(this@MultiViewActivity)
                    redirectToLogin(true)
                } else {
                    Toast.makeText(this@MultiViewActivity, e.message ?: "加载设备失败", Toast.LENGTH_LONG).show()
                }
            } catch (e: Exception) {
                Toast.makeText(this@MultiViewActivity, e.message ?: "网络异常", Toast.LENGTH_LONG).show()
            }
        }
    }

    private fun applySelectedDevices() {
        val savedIds = SessionPrefs.getSelectedDeviceIds(this)
        visibleDevices = if (savedIds.isEmpty()) {
            allDevices
        } else {
            val map = allDevices.associateBy { it.id }
            val filtered = savedIds.mapNotNull { map[it] }
            if (filtered.isEmpty()) allDevices else filtered
        }
    }

    private fun totalPageCount(): Int {
        if (visibleDevices.isEmpty()) return 1
        return ((visibleDevices.size - 1) / layoutMode.pageSize) + 1
    }

    @OptIn(UnstableApi::class)
    private fun rebuildGridAndPlay() {
        releaseAllSlots()
        cameraGrid.removeAllViews()

        val displayList = if (singleFullscreenDeviceId != null) {
            allDevices.filter { it.id == singleFullscreenDeviceId }
        } else {
            val totalPages = totalPageCount()
            if (currentPage >= totalPages) currentPage = 0
            val start = currentPage * layoutMode.pageSize
            visibleDevices.drop(start).take(layoutMode.pageSize)
        }

        val cols = if (singleFullscreenDeviceId != null) 1 else layoutMode.cols
        val rows = if (singleFullscreenDeviceId != null) 1 else layoutMode.rows
        cameraGrid.columnCount = cols
        cameraGrid.rowCount = rows

        tvPageIndicator.text = if (singleFullscreenDeviceId != null) {
            "单路全屏（双击返回）"
        } else {
            "${currentPage + 1} / ${totalPageCount()} 页"
        }

        if (displayList.isEmpty()) {
            val emptyTv = TextView(this).apply {
                text = "暂无摄像机，请在左侧菜单进入网页后台添加"
                setTextColor(Color.parseColor("#9AA4B0"))
                gravity = Gravity.CENTER
                textSize = 15f
            }
            cameraGrid.addView(emptyTv, GridLayout.LayoutParams().apply {
                width = GridLayout.LayoutParams.MATCH_PARENT
                height = GridLayout.LayoutParams.MATCH_PARENT
            })
            return
        }

        val dataSourceFactory = ApiClient.buildDataSourceFactory(ignoreSsl, currentToken)
        val inflater = LayoutInflater.from(this)

        for (index in 0 until (cols * rows)) {
            val lp = GridLayout.LayoutParams().apply {
                width = 0
                height = 0
                rowSpec = GridLayout.spec(index / cols, 1f)
                columnSpec = GridLayout.spec(index % cols, 1f)
            }

            if (index >= displayList.size) {
                val blank = View(this).apply { setBackgroundColor(Color.BLACK) }
                cameraGrid.addView(blank, lp)
                continue
            }

            val device = displayList[index]
            val cellView = inflater.inflate(R.layout.item_camera_cell, cameraGrid, false)
            val tvName = cellView.findViewById<TextView>(R.id.tvCameraName)
            val playerView = cellView.findViewById<PlayerView>(R.id.playerView)
            val llPlaceholder = cellView.findViewById<View>(R.id.llCellPlaceholder)
            val ivNoVideo = cellView.findViewById<ImageView>(R.id.ivCellNoVideo)
            val tvStatus = cellView.findViewById<TextView>(R.id.tvCellStatus)
            val tvBadge = cellView.findViewById<TextView>(R.id.tvCellBadge)

            tvName.text = device.name
            tvName.visibility = if (!isInPip && showInfoBar) View.VISIBLE else View.GONE
            playerView.resizeMode = if (isInPip || !keepAspectRatio) {
                AspectRatioFrameLayout.RESIZE_MODE_FILL
            } else {
                AspectRatioFrameLayout.RESIZE_MODE_FIT
            }

            val player = ExoPlayer.Builder(this)
                .setMediaSourceFactory(DefaultMediaSourceFactory(dataSourceFactory))
                .build()
            player.volume = if (isInPip && !isPipMuted) 1f else 0f
            playerView.player = player

            val slot = CameraSlot(
                device = device,
                rootView = cellView,
                tvName = tvName,
                playerView = playerView,
                llPlaceholder = llPlaceholder,
                ivNoVideo = ivNoVideo,
                tvStatus = tvStatus,
                tvBadge = tvBadge,
                player = player
            )

            player.addListener(object : Player.Listener {
                override fun onPlaybackStateChanged(state: Int) {
                    when (state) {
                        Player.STATE_READY -> {
                            llPlaceholder.visibility = View.GONE
                            tvBadge.visibility = if (isInPip) View.GONE else View.VISIBLE
                        }
                        Player.STATE_BUFFERING -> {
                            ivNoVideo.visibility = View.GONE
                            tvStatus.text = "缓冲中..."
                            llPlaceholder.visibility = View.VISIBLE
                        }
                        Player.STATE_ENDED -> {
                            if (!isLiveMode) {
                                playNextRecordingSegment(slot)
                            }
                        }
                        else -> {}
                    }
                }

                override fun onPlayerError(error: PlaybackException) {
                    ivNoVideo.visibility = View.GONE
                    tvStatus.text = "播放失败，点击重试"
                    llPlaceholder.visibility = View.VISIBLE
                }
            })

            var lastTapMs = 0L
            cellView.setOnClickListener {
                val now = System.currentTimeMillis()
                focusedDeviceId = device.id
                updateSlotHighlights()
                updateRulerFilter()
                if (now - lastTapMs < 320) {
                    singleFullscreenDeviceId = if (singleFullscreenDeviceId == device.id) null else device.id
                    rebuildGridAndPlay()
                } else if (llPlaceholder.visibility == View.VISIBLE && tvStatus.text.contains("失败")) {
                    if (isLiveMode) startLiveForSlot(slot) else seekSlotToEpoch(slot, currentEpochSec)
                }
                lastTapMs = now
            }

            slots.add(slot)
            cameraGrid.addView(cellView, lp)
        }

        if (focusedDeviceId == null || slots.none { it.device.id == focusedDeviceId }) {
            focusedDeviceId = slots.firstOrNull()?.device?.id
        }
        updateSlotHighlights()

        if (isLiveMode) {
            slots.forEach { startLiveForSlot(it) }
        } else {
            seekAllToEpoch(currentEpochSec)
        }
    }

    private fun updateSlotHighlights() {
        slots.forEach { slot ->
            val selected = slot.device.id == focusedDeviceId && slots.size > 1
            slot.rootView.setBackgroundColor(
                if (selected) Color.parseColor("#1E88E5") else Color.parseColor("#111317")
            )
        }
    }

    private fun startLiveForSlot(slot: CameraSlot) {
        slot.currentRecording = null
        slot.playerView.visibility = View.VISIBLE
        slot.ivNoVideo.visibility = View.GONE
        slot.tvBadge.text = "LIVE"
        slot.tvBadge.setTextColor(Color.parseColor("#60A5FA"))
        slot.tvStatus.text = "正在连接 ${slot.device.name}..."
        slot.llPlaceholder.visibility = View.VISIBLE

        lifecycleScope.launch {
            try {
                val session = ApiClient.startStream(
                    baseUrl = currentAccount.normalizedBaseUrl(),
                    token = currentToken,
                    deviceId = slot.device.id,
                    mode = "hls",
                    quality = "hd",
                    ignoreSsl = ignoreSsl
                )
                if (!slots.contains(slot)) return@launch
                slot.liveStreamKey = session.key
                val path = session.hlsPath.ifBlank { session.flvPath }
                val streamUrl = ApiClient.resolveMediaUrl(currentAccount.normalizedBaseUrl(), path, currentToken)
                if (streamUrl.isBlank()) {
                    slot.tvStatus.text = "未获取到流地址"
                    return@launch
                }
                slot.player.playbackParameters = PlaybackParameters(1.0f)
                slot.player.setMediaItem(MediaItem.fromUri(streamUrl))
                slot.player.prepare()
                slot.player.playWhenReady = !isPaused
            } catch (e: Exception) {
                if (slots.contains(slot)) {
                    slot.ivNoVideo.visibility = View.GONE
                    slot.tvStatus.text = "取流失败\n${e.message ?: ""}"
                    slot.llPlaceholder.visibility = View.VISIBLE
                }
            }
        }
    }

    private fun updateLiveButtonStates() {
        val canGoForward = !isLiveMode
        btnNextEvent.isEnabled = canGoForward
        btnNextEvent.alpha = if (canGoForward) 1.0f else 0.35f
        btnForward10.isEnabled = canGoForward
        btnForward10.alpha = if (canGoForward) 1.0f else 0.35f
    }

    private fun switchToLive() {
        isLiveMode = true
        isPaused = false
        updateLiveButtonStates()
        btnPlayPause.setImageResource(R.drawable.ic_ds_pause)
        btnLive.setBackgroundResource(R.drawable.bg_ds_btn_live)
        currentEpochSec = System.currentTimeMillis() / 1000L
        timelineRuler.setCurrentEpochSec(currentEpochSec)
        updateTimeBubble(currentEpochSec)
        slots.forEach { startLiveForSlot(it) }
    }

    private fun seekAllToEpoch(epochSec: Long) {
        isLiveMode = false
        isPaused = false
        updateLiveButtonStates()
        btnPlayPause.setImageResource(R.drawable.ic_ds_pause)
        btnLive.setBackgroundResource(R.drawable.bg_ds_btn_live_off)

        val targetDate = synchronized(dateOnlyFormat) { dateOnlyFormat.format(Date(epochSec * 1000L)) }
        if (targetDate != selectedDate) {
            selectedDate = targetDate
            lifecycleScope.launch {
                refreshTimelineDataForDate(selectedDate)
                slots.forEach { seekSlotToEpoch(it, epochSec) }
            }
        } else {
            slots.forEach { seekSlotToEpoch(it, epochSec) }
        }
    }

    private fun seekSlotToEpoch(slot: CameraSlot, epochSec: Long) {
        // 严格匹配当前时间点，绝不提前抢跑未来的录像
        val rec = allRecordings.firstOrNull {
            it.deviceId == slot.device.id && epochSec in it.startEpochSec..it.endEpochSec
        }

        if (rec == null) {
            slot.currentRecording = null
            slot.player.stop()
            slot.player.clearMediaItems()
            slot.playerView.visibility = View.INVISIBLE
            slot.tvBadge.text = "回放"
            slot.tvBadge.setTextColor(Color.parseColor("#F59E0B"))
            slot.ivNoVideo.visibility = View.VISIBLE
            slot.tvStatus.text = "该时段无录像"
            slot.llPlaceholder.visibility = View.VISIBLE
            return
        }

        slot.playerView.visibility = View.VISIBLE
        slot.ivNoVideo.visibility = View.GONE
        val offsetMs = ((epochSec - rec.startEpochSec).coerceAtLeast(0L)) * 1000L
        slot.tvBadge.text = "回放"
        slot.tvBadge.setTextColor(Color.parseColor("#F59E0B"))

        if (slot.currentRecording?.id == rec.id && slot.player.mediaItemCount > 0) {
            slot.player.seekTo(offsetMs)
            slot.player.playbackParameters = PlaybackParameters(playbackSpeed)
            slot.player.playWhenReady = !isPaused
            slot.llPlaceholder.visibility = View.GONE
            return
        }

        slot.currentRecording = rec
        slot.tvStatus.text = "正在加载录像..."
        slot.llPlaceholder.visibility = View.VISIBLE

        lifecycleScope.launch {
            try {
                val playInfo = ApiClient.getRecordingPlayInfo(
                    baseUrl = currentAccount.normalizedBaseUrl(),
                    token = currentToken,
                    recordingId = rec.id,
                    ignoreSsl = ignoreSsl
                )
                if (!slots.contains(slot)) return@launch
                val mediaUrl = ApiClient.resolveMediaUrl(
                    currentAccount.normalizedBaseUrl(),
                    playInfo.url,
                    currentToken
                )
                slot.player.setMediaItem(MediaItem.fromUri(mediaUrl))
                slot.player.prepare()
                slot.player.seekTo(offsetMs)
                slot.player.playbackParameters = PlaybackParameters(playbackSpeed)
                slot.player.playWhenReady = !isPaused
            } catch (e: Exception) {
                if (slots.contains(slot)) {
                    slot.ivNoVideo.visibility = View.GONE
                    slot.tvStatus.text = "录像加载失败\n${e.message ?: ""}"
                    slot.llPlaceholder.visibility = View.VISIBLE
                }
            }
        }
    }

    private fun playNextRecordingSegment(slot: CameraSlot) {
        val cur = slot.currentRecording ?: return
        val next = allRecordings
            .filter { it.deviceId == slot.device.id && it.id != cur.id && currentEpochSec in (it.startEpochSec - 2)..it.endEpochSec }
            .minByOrNull { it.startEpochSec }
        if (next != null) {
            seekSlotToEpoch(slot, maxOf(currentEpochSec, next.startEpochSec))
        } else {
            seekSlotToEpoch(slot, currentEpochSec)
        }
    }

    private suspend fun refreshTimelineDataForDate(date: String) {
        try {
            allRecordings = ApiClient.getRecordings(
                baseUrl = currentAccount.normalizedBaseUrl(),
                token = currentToken,
                date = date,
                deviceId = null,
                ignoreSsl = ignoreSsl
            )
            allEvents = ApiClient.getEvents(
                baseUrl = currentAccount.normalizedBaseUrl(),
                token = currentToken,
                date = date,
                deviceId = null,
                ignoreSsl = ignoreSsl
            )
            updateRulerFilter()
        } catch (_: Exception) {
        }
    }

    private fun updateRulerFilter() {
        val visibleIds = slots.map { it.device.id }.toSet()
        // 单路全屏时只显示当前一路；多路观看时显示页面全部可见摄像机的录像合集
        val recs = if (singleFullscreenDeviceId != null) {
            allRecordings.filter { it.deviceId == singleFullscreenDeviceId }
        } else {
            allRecordings.filter { it.deviceId in visibleIds }.ifEmpty { allRecordings }
        }
        val evs = if (singleFullscreenDeviceId != null) {
            allEvents.filter { it.deviceId == singleFullscreenDeviceId }
        } else {
            allEvents.filter { it.deviceId in visibleIds }.ifEmpty { allEvents }
        }
        timelineRuler.setData(recs, evs)
    }

    private fun jumpEvent(previous: Boolean) {
        val visibleIds = slots.map { it.device.id }.toSet()
        val visRecs = if (singleFullscreenDeviceId != null) {
            allRecordings.filter { it.deviceId == singleFullscreenDeviceId }
        } else {
            allRecordings.filter { it.deviceId in visibleIds }.ifEmpty { allRecordings }
        }
        // 直接按每段录像的精确起始时间跳转，避免预录偏移或同段内多次事件导致落在半截
        val startTimes = visRecs.map { it.startEpochSec }.distinct().sorted()
        if (startTimes.isEmpty()) {
            return
        }
        val targetSec = if (previous) {
            startTimes.lastOrNull { it < currentEpochSec - 3 }
        } else {
            startTimes.firstOrNull { it > currentEpochSec + 3 }
        } ?: return

        currentEpochSec = targetSec
        timelineRuler.animateToEpochSec(targetSec) { updateTimeBubble(it) }
        seekAllToEpoch(targetSec)
    }

    private fun enterPipMode() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            if (visibleDevices.isEmpty()) {
                Toast.makeText(this, "暂无可浮窗播放的摄像机", Toast.LENGTH_SHORT).show()
                return
            }
            // 默认显示第 1 路监控画面
            pipCameraIndex = 0
            prePipFullscreenDeviceId = singleFullscreenDeviceId
            isInPip = true
            topBar.visibility = View.GONE
            timelinePanel.visibility = View.GONE
            singleFullscreenDeviceId = visibleDevices[pipCameraIndex].id
            rebuildGridAndPlay()

            try {
                enterPictureInPictureMode(buildPipParams())
            } catch (e: Exception) {
                isInPip = false
                topBar.visibility = View.VISIBLE
                timelinePanel.visibility = View.VISIBLE
                singleFullscreenDeviceId = prePipFullscreenDeviceId
                rebuildGridAndPlay()
                Toast.makeText(this, "无法开启浮动小窗: ${e.message}", Toast.LENGTH_SHORT).show()
            }
        } else {
            Toast.makeText(this, "当前系统版本不支持浮动小窗", Toast.LENGTH_SHORT).show()
        }
    }

    @RequiresApi(Build.VERSION_CODES.O)
    private fun buildPipParams(): PictureInPictureParams {
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE

        val prevIntent = PendingIntent.getBroadcast(
            this, 101, Intent(ACTION_PIP_PREV).setPackage(packageName), flags
        )
        val muteIntent = PendingIntent.getBroadcast(
            this, 102, Intent(ACTION_PIP_MUTE).setPackage(packageName), flags
        )
        val nextIntent = PendingIntent.getBroadcast(
            this, 103, Intent(ACTION_PIP_NEXT).setPackage(packageName), flags
        )

        val prevAction = RemoteAction(
            Icon.createWithResource(this, R.drawable.ic_pip_prev),
            "上一个",
            "上一个监控画面",
            prevIntent
        ).apply {
            isEnabled = pipCameraIndex > 0
        }

        val muteAction = RemoteAction(
            Icon.createWithResource(this, if (isPipMuted) R.drawable.ic_pip_mute else R.drawable.ic_pip_unmute),
            if (isPipMuted) "取消静音" else "静音",
            "切换声音",
            muteIntent
        )

        val nextAction = RemoteAction(
            Icon.createWithResource(this, R.drawable.ic_pip_next),
            "下一个",
            "下一个监控画面",
            nextIntent
        ).apply {
            isEnabled = pipCameraIndex < visibleDevices.size - 1
        }

        return PictureInPictureParams.Builder()
            .setAspectRatio(Rational(16, 9))
            .setActions(listOf(prevAction, muteAction, nextAction))
            .build()
    }

    private fun switchPipCamera(delta: Int) {
        if (!isInPip || visibleDevices.isEmpty()) return
        val nextIdx = (pipCameraIndex + delta).coerceIn(0, visibleDevices.size - 1)
        if (nextIdx == pipCameraIndex) return
        pipCameraIndex = nextIdx
        singleFullscreenDeviceId = visibleDevices[pipCameraIndex].id
        rebuildGridAndPlay()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            setPictureInPictureParams(buildPipParams())
        }
    }

    private fun togglePipMute() {
        isPipMuted = !isPipMuted
        slots.forEach { it.player.volume = if (isPipMuted) 0f else 1f }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && isInPip) {
            setPictureInPictureParams(buildPipParams())
        }
    }

    override fun onPictureInPictureModeChanged(
        isInPictureInPictureMode: Boolean,
        newConfig: Configuration
    ) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
        isInPip = isInPictureInPictureMode
        if (!isInPictureInPictureMode) {
            // 退出浮窗还原：恢复多路画面与顶栏/时间轴
            topBar.visibility = View.VISIBLE
            timelinePanel.visibility = View.VISIBLE
            singleFullscreenDeviceId = prePipFullscreenDeviceId
            rebuildGridAndPlay()
        }
    }

    private fun showSpeedBottomSheet() {
        val dialog = BottomSheetDialog(this)
        val view = layoutInflater.inflate(R.layout.bottom_sheet_speed_menu, null)
        val container = view.findViewById<LinearLayout>(R.id.speedListContainer)
        dialog.setContentView(view)

        val options = listOf(
            0.25f to "0.25 倍",
            0.5f to "0.5 倍",
            1.0f to "正常",
            1.5f to "1.5 倍",
            2.0f to "2.0 倍",
            3.0f to "3.0 倍",
            5.0f to "5.0 倍",
            8.0f to "MAX (仅播放关键帧)"
        )

        options.forEachIndexed { idx, (speed, label) ->
            val row = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(56, 36, 56, 36)
            }
            val tvLabel = TextView(this).apply {
                text = label
                textSize = 16f
                setTextColor(Color.parseColor("#1F2937"))
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            }
            val tvCheck = TextView(this).apply {
                text = if (playbackSpeed == speed) "✓" else ""
                textSize = 18f
                setTextColor(Color.parseColor("#1A84E0"))
            }
            row.addView(tvLabel)
            row.addView(tvCheck)
            row.setOnClickListener {
                playbackSpeed = speed
                btnSpeed.text = if (speed >= 8.0f) "MAX" else "${speed}x"
                if (!isLiveMode) {
                    slots.forEach { it.player.playbackParameters = PlaybackParameters(playbackSpeed) }
                }
                dialog.dismiss()
            }
            container.addView(row)

            if (idx < options.size - 1) {
                val divider = View(this).apply {
                    setBackgroundColor(Color.parseColor("#E5E7EB"))
                    layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 1)
                }
                container.addView(divider)
            }
        }

        dialog.show()
    }

    private fun showDatePicker() {
        val cal = Calendar.getInstance()
        cal.timeInMillis = currentEpochSec * 1000L
        DatePickerDialog(
            this,
            { _, year, month, day ->
                val picked = String.format(Locale.getDefault(), "%04d-%02d-%02d", year, month + 1, day)
                selectedDate = picked
                lifecycleScope.launch {
                    refreshTimelineDataForDate(picked)
                    val firstRec = allRecordings.firstOrNull()
                    if (firstRec != null) {
                        currentEpochSec = firstRec.startEpochSec
                        timelineRuler.setCurrentEpochSec(currentEpochSec)
                        updateTimeBubble(currentEpochSec)
                        seekAllToEpoch(currentEpochSec)
                    } else {
                        Toast.makeText(this@MultiViewActivity, "$picked 暂无录像", Toast.LENGTH_SHORT).show()
                    }
                }
            },
            cal.get(Calendar.YEAR),
            cal.get(Calendar.MONTH),
            cal.get(Calendar.DAY_OF_MONTH)
        ).show()
    }

    private fun showLayoutBottomSheet() {
        val dialog = BottomSheetDialog(this)
        val view = layoutInflater.inflate(R.layout.bottom_sheet_layout_menu, null)
        dialog.setContentView(view)

        val opt1x2 = view.findViewById<TextView>(R.id.optLayout1x2)
        val opt1x3 = view.findViewById<TextView>(R.id.optLayout1x3)
        val opt2x2 = view.findViewById<TextView>(R.id.optLayout2x2)
        val opt2x3 = view.findViewById<TextView>(R.id.optLayout2x3)
        val tvInfoCheck = view.findViewById<TextView>(R.id.tvInfoBarCheck)
        val tvAspectCheck = view.findViewById<TextView>(R.id.tvAspectCheck)

        fun styleLayoutBtn(tv: TextView, mode: GridLayoutMode) {
            val active = layoutMode == mode
            tv.setBackgroundColor(if (active) Color.parseColor("#E3F2FD") else Color.TRANSPARENT)
            tv.setTextColor(if (active) Color.parseColor("#1565C0") else Color.parseColor("#1E88E5"))
            tv.setOnClickListener {
                layoutMode = mode
                singleFullscreenDeviceId = null
                currentPage = 0
                SessionPrefs.setLayoutMode(this, mode)
                dialog.dismiss()
                rebuildGridAndPlay()
            }
        }

        styleLayoutBtn(opt1x2, GridLayoutMode.GRID_1X2)
        styleLayoutBtn(opt1x3, GridLayoutMode.GRID_1X3)
        styleLayoutBtn(opt2x2, GridLayoutMode.GRID_2X2)
        styleLayoutBtn(opt2x3, GridLayoutMode.GRID_2X3)

        tvInfoCheck.visibility = if (showInfoBar) View.VISIBLE else View.INVISIBLE
        tvAspectCheck.visibility = if (keepAspectRatio) View.VISIBLE else View.INVISIBLE

        view.findViewById<View>(R.id.optEditLayout).setOnClickListener {
            dialog.dismiss()
            showEditLayoutDialog()
        }

        view.findViewById<View>(R.id.optDownload).setOnClickListener {
            dialog.dismiss()
            downloadActiveRecording()
        }

        view.findViewById<View>(R.id.optInfoBar).setOnClickListener {
            showInfoBar = !showInfoBar
            SessionPrefs.setShowInfoBar(this, showInfoBar)
            tvInfoCheck.visibility = if (showInfoBar) View.VISIBLE else View.INVISIBLE
            slots.forEach { it.tvName.visibility = if (showInfoBar) View.VISIBLE else View.GONE }
        }

        view.findViewById<View>(R.id.optAspectRatio).setOnClickListener {
            keepAspectRatio = !keepAspectRatio
            SessionPrefs.setKeepAspectRatio(this, keepAspectRatio)
            tvAspectCheck.visibility = if (keepAspectRatio) View.VISIBLE else View.INVISIBLE
            val mode = if (keepAspectRatio) {
                AspectRatioFrameLayout.RESIZE_MODE_FIT
            } else {
                AspectRatioFrameLayout.RESIZE_MODE_FILL
            }
            slots.forEach { it.playerView.resizeMode = mode }
        }

        dialog.show()
    }

    private fun showEditLayoutDialog() {
        if (allDevices.isEmpty()) {
            Toast.makeText(this, "暂无可选摄像机", Toast.LENGTH_SHORT).show()
            return
        }
        val names = allDevices.map { it.name }.toTypedArray()
        val visibleIds = visibleDevices.map { it.id }.toSet()
        val checked = BooleanArray(allDevices.size) { i -> allDevices[i].id in visibleIds }

        AlertDialog.Builder(this)
            .setTitle("编辑版面（勾选要显示的摄像机）")
            .setMultiChoiceItems(names, checked) { _, which, isChecked ->
                checked[which] = isChecked
            }
            .setPositiveButton("确定") { _, _ ->
                val chosen = allDevices.filterIndexed { i, _ -> checked[i] }.map { it.id }
                if (chosen.isEmpty()) {
                    Toast.makeText(this, "请至少保留一台摄像机", Toast.LENGTH_SHORT).show()
                    return@setPositiveButton
                }
                SessionPrefs.setSelectedDeviceIds(this, chosen)
                applySelectedDevices()
                singleFullscreenDeviceId = null
                currentPage = 0
                rebuildGridAndPlay()
            }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun downloadActiveRecording() {
        val activeSlot = slots.firstOrNull { it.device.id == focusedDeviceId } ?: slots.firstOrNull()
        val rec = activeSlot?.currentRecording
        if (rec != null) {
            enqueueRecordingDownload(rec)
        } else {
            showRecordingsDialog(downloadMode = true)
        }
    }

    private fun enqueueRecordingDownload(rec: RecordingItem) {
        try {
            val url = ApiClient.resolveMediaUrl(
                currentAccount.normalizedBaseUrl(),
                rec.fileUrl,
                currentToken
            )
            val fileName = "${rec.deviceName}_${rec.startedAt.replace(":", "-").replace(" ", "_")}.mp4"
            val req = DownloadManager.Request(Uri.parse(url)).apply {
                setTitle(fileName)
                setMimeType("video/mp4")
                setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName)
            }
            val dm = getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
            dm.enqueue(req)
            Toast.makeText(this, "开始下载录像: $fileName", Toast.LENGTH_SHORT).show()
        } catch (e: Exception) {
            Toast.makeText(this, "下载失败: ${e.message}", Toast.LENGTH_LONG).show()
        }
    }

    private fun showCamerasDialog() {
        if (allDevices.isEmpty()) {
            Toast.makeText(this, "暂无摄像机", Toast.LENGTH_SHORT).show()
            return
        }
        val items = allDevices.map { d ->
            val st = if (d.isOnline) "● 在线" else "○ 离线"
            "${d.name}  [$st]  (${d.host})"
        }.toTypedArray()

        AlertDialog.Builder(this)
            .setTitle("摄像机列表 (${allDevices.size})")
            .setItems(items) { _, which ->
                singleFullscreenDeviceId = allDevices[which].id
                focusedDeviceId = allDevices[which].id
                rebuildGridAndPlay()
            }
            .setPositiveButton("恢复多路") { _, _ ->
                singleFullscreenDeviceId = null
                rebuildGridAndPlay()
            }
            .setNegativeButton("关闭", null)
            .show()
    }

    private fun showRecordingsDialog(downloadMode: Boolean = false) {
        if (allRecordings.isEmpty()) {
            Toast.makeText(this, "$selectedDate 暂无录像", Toast.LENGTH_SHORT).show()
            return
        }
        val items = allRecordings.map { r ->
            "${r.deviceName}  ${r.startedAt.takeLast(8)} (${r.duration}秒 · ${r.sizeText})"
        }.toTypedArray()

        AlertDialog.Builder(this)
            .setTitle(if (downloadMode) "选择要下载的录像 ($selectedDate)" else "录像列表 ($selectedDate)")
            .setItems(items) { _, which ->
                val rec = allRecordings[which]
                if (downloadMode) {
                    enqueueRecordingDownload(rec)
                } else {
                    focusedDeviceId = rec.deviceId
                    currentEpochSec = rec.startEpochSec
                    timelineRuler.setCurrentEpochSec(currentEpochSec)
                    updateTimeBubble(currentEpochSec)
                    seekAllToEpoch(currentEpochSec)
                }
            }
            .setNeutralButton("切换日期") { _, _ -> showDatePicker() }
            .setNegativeButton("关闭", null)
            .show()
    }

    private fun showEventsDialog() {
        if (allEvents.isEmpty()) {
            Toast.makeText(this, "$selectedDate 暂无告警事件", Toast.LENGTH_SHORT).show()
            return
        }
        val items = allEvents.map { ev ->
            "${ev.createdAt.takeLast(8)}  [${ev.deviceName}] ${ev.typeName}"
        }.toTypedArray()

        AlertDialog.Builder(this)
            .setTitle("告警事件 ($selectedDate)")
            .setItems(items) { _, which ->
                val ev = allEvents[which]
                focusedDeviceId = ev.deviceId
                currentEpochSec = ev.epochSec
                timelineRuler.setCurrentEpochSec(currentEpochSec)
                updateTimeBubble(currentEpochSec)
                seekAllToEpoch(currentEpochSec)
            }
            .setNeutralButton("切换日期") { _, _ -> showDatePicker() }
            .setNegativeButton("关闭", null)
            .show()
    }

    private fun startTicker() {
        tickerJob?.cancel()
        tickerJob = lifecycleScope.launch {
            var tickCount = 0
            while (isActive) {
                tickCount++
                if (isLiveMode) {
                    currentEpochSec = System.currentTimeMillis() / 1000L
                    timelineRuler.setCurrentEpochSec(currentEpochSec)
                    updateTimeBubble(currentEpochSec)
                } else if (!isPaused) {
                    val activeSlot = slots.firstOrNull { it.device.id == focusedDeviceId && it.currentRecording != null }
                        ?: slots.firstOrNull { it.currentRecording != null }
                    val rec = activeSlot?.currentRecording
                    if (activeSlot != null && rec != null && activeSlot.player.isPlaying) {
                        val posSec = rec.startEpochSec + (activeSlot.player.currentPosition / 1000L)
                        currentEpochSec = posSec
                        timelineRuler.setCurrentEpochSec(posSec)
                        updateTimeBubble(posSec)
                        // 主时钟走到新时刻时，自动唤醒刚好进入录像区间的等待画面
                        slots.forEach { other ->
                            if (other.currentRecording == null) {
                                val hasHit = allRecordings.any {
                                    it.deviceId == other.device.id && posSec in it.startEpochSec..it.endEpochSec
                                }
                                if (hasHit) seekSlotToEpoch(other, posSec)
                            }
                        }
                    }
                }
                // 每 30 秒自动刷新当天录像与事件列表，新录完的片段自动显示蓝条
                if (tickCount % 30 == 0) {
                    refreshTimelineDataForDate(selectedDate)
                }
                delay(1000L)
            }
        }
    }

    private fun updateTimeBubble(epochSec: Long) {
        val date = Date(epochSec * 1000L)
        tvCurrentTime.text = if (isLiveMode) {
            synchronized(timeOnlyFormat) { timeOnlyFormat.format(date) }
        } else {
            synchronized(dateTimeBubbleFormat) { dateTimeBubbleFormat.format(date) }
        }
    }

    private fun setupBackNavigation() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (drawerLayout.isDrawerOpen(GravityCompat.START)) {
                    drawerLayout.closeDrawer(GravityCompat.START)
                    return
                }
                if (singleFullscreenDeviceId != null) {
                    singleFullscreenDeviceId = null
                    rebuildGridAndPlay()
                    return
                }
                val now = System.currentTimeMillis()
                if (now - lastBackPressMs < 2000) {
                    finish()
                } else {
                    lastBackPressMs = now
                    Toast.makeText(this@MultiViewActivity, R.string.press_back_again, Toast.LENGTH_SHORT).show()
                }
            }
        })
    }

    private fun releaseAllSlots() {
        val keysToStop = slots.mapNotNull { it.liveStreamKey.takeIf { k -> k.isNotBlank() } }
        slots.forEach { it.player.release() }
        slots.clear()
        if (keysToStop.isNotEmpty()) {
            lifecycleScope.launch {
                keysToStop.forEach { key ->
                    ApiClient.stopStream(currentAccount.normalizedBaseUrl(), currentToken, key, ignoreSsl)
                }
            }
        }
    }

    private fun redirectToLogin(force: Boolean) {
        val intent = Intent(this, LoginActivity::class.java).apply {
            putExtra(LoginActivity.EXTRA_FORCE_LOGIN, force)
        }
        startActivity(intent)
        finish()
    }

    override fun onPause() {
        super.onPause()
        slots.forEach { it.player.pause() }
    }

    override fun onResume() {
        super.onResume()
        if (!isPaused) {
            slots.forEach { it.player.play() }
        }
    }

    override fun onDestroy() {
        try { unregisterReceiver(pipReceiver) } catch (_: Exception) {}
        tickerJob?.cancel()
        releaseAllSlots()
        super.onDestroy()
    }

    companion object {
        private const val ACTION_PIP_PREV = "com.fncam.app.ACTION_PIP_PREV"
        private const val ACTION_PIP_NEXT = "com.fncam.app.ACTION_PIP_NEXT"
        private const val ACTION_PIP_MUTE = "com.fncam.app.ACTION_PIP_MUTE"
    }
}
