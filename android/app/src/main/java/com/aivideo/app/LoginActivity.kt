package com.aivideo.app

import android.content.Intent
import android.os.Bundle
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import ui.feice.mochi.basic.MochiButton
import ui.feice.mochi.basic.MochiButtonStyle
import ui.feice.mochi.basic.MochiIconButton
import ui.feice.mochi.basic.MochiSheet
import ui.feice.mochi.basic.MochiSheetContent
import ui.feice.mochi.basic.MochiSheetHeader
import ui.feice.mochi.basic.MochiSwitch
import ui.feice.mochi.basic.MochiTextField
import ui.feice.mochi.basic.MochiTextFieldDefaults
import ui.feice.mochi.basic.Text
import ui.feice.mochi.basic.rememberMochiSheetState
import ui.feice.mochi.icons.MochiLucideIcon
import ui.feice.mochi.ios.MochiIosTheme
import ui.feice.mochi.list.MochiListRow
import ui.feice.mochi.list.MochiListSection
import ui.feice.mochi.theme.MochiTheme

class LoginActivity : ComponentActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)

        val forceLogin = intent.getBooleanExtra(EXTRA_FORCE_LOGIN, false)
        setContent {
            MochiIosTheme(
                isDark = true,
                pureBlackDark = false,
                glass = true
            ) {
                LoginScreen(
                    forceLogin = forceLogin,
                    onLoginSuccess = { enterMultiView() }
                )
            }
        }
    }

    private fun enterMultiView() {
        startActivity(Intent(this, MultiViewActivity::class.java))
        finish()
    }

    companion object {
        const val EXTRA_FORCE_LOGIN = "force_login"
    }
}

@Composable
private fun LoginScreen(
    forceLogin: Boolean,
    onLoginSuccess: () -> Unit
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    val initialAccount = remember { SessionPrefs.getCurrentAccount(context) }
    val initialToken = remember { SessionPrefs.getToken(context) }

    var address by remember { mutableStateOf(initialAccount?.displayHost() ?: "") }
    var username by remember { mutableStateOf(initialAccount?.username ?: "admin") }
    var password by remember { mutableStateOf(initialAccount?.password ?: "") }
    var useHttps by remember { mutableStateOf(initialAccount?.useHttps ?: false) }
    var rememberLogin by remember { mutableStateOf(SessionPrefs.isRememberLogin(context)) }
    var keepScreenOn by remember { mutableStateOf(SessionPrefs.isKeepScreenOn(context)) }
    var ignoreSsl by remember { mutableStateOf(SessionPrefs.isIgnoreSsl(context)) }

    var isLoading by remember { mutableStateOf(false) }
    var statusMessage by remember { mutableStateOf<String?>(null) }
    var addressError by remember { mutableStateOf<String?>(null) }
    var historyList by remember { mutableStateOf(SessionPrefs.getHistory(context)) }

    val historySheet = rememberMochiSheetState()
    val settingsSheet = rememberMochiSheetState()

    // 启动时先检测上次服务器是否连通，不通则停留在登录页提示「无法连接，请检查网络」
    LaunchedEffect(Unit) {
        if (!forceLogin &&
            SessionPrefs.isRememberLogin(context) &&
            initialAccount != null &&
            initialToken.isNotBlank()
        ) {
            isLoading = true
            statusMessage = "正在检测服务器连接..."
            val reachable = ApiClient.checkSession(
                baseUrl = initialAccount.normalizedBaseUrl(),
                token = initialToken,
                ignoreSsl = SessionPrefs.isIgnoreSsl(context)
            )
            isLoading = false
            statusMessage = null
            if (reachable) {
                onLoginSuccess()
            } else {
                Toast.makeText(context, "无法连接，请检查网络", Toast.LENGTH_SHORT).show()
            }
        }
    }

    fun performLogin() {
        val rawAddress = address.trim()
        val user = username.trim()
        val pwd = password

        if (rawAddress.isEmpty()) {
            addressError = "请输入服务器地址"
            return
        }
        addressError = null
        if (user.isEmpty() || pwd.isEmpty()) {
            Toast.makeText(context, "请输入账号和密码", Toast.LENGTH_SHORT).show()
            return
        }

        val resolvedHttps = when {
            rawAddress.startsWith("https://", ignoreCase = true) -> true
            rawAddress.startsWith("http://", ignoreCase = true) -> false
            else -> useHttps
        }

        val account = SavedAccount(
            address = rawAddress,
            username = user,
            password = pwd,
            useHttps = resolvedHttps
        )

        isLoading = true
        statusMessage = "正在登录..."
        scope.launch {
            try {
                val result = ApiClient.login(
                    baseUrl = account.normalizedBaseUrl(),
                    username = user,
                    password = pwd,
                    ignoreSsl = ignoreSsl
                )
                SessionPrefs.saveSession(
                    context = context,
                    account = account,
                    token = result.token,
                    rememberLogin = rememberLogin
                )
                onLoginSuccess()
            } catch (e: Exception) {
                Toast.makeText(context, e.message ?: "无法连接，请检查网络", Toast.LENGTH_LONG).show()
            } finally {
                isLoading = false
                statusMessage = null
            }
        }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(
                Brush.verticalGradient(
                    colors = listOf(
                        Color(0xFF0A1628),
                        Color(0xFF0B1019),
                        Color(0xFF070A0F)
                    )
                )
            )
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding()
                .imePadding()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 16.dp),
            horizontalAlignment = Alignment.CenterHorizontally
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.End
            ) {
                MochiIconButton(
                    onClick = { settingsSheet.show() },
                    style = MochiButtonStyle.Glass
                ) {
                    MochiLucideIcon("settings", size = 20.dp, contentDescription = "连接设置")
                }
            }

            Spacer(Modifier.height(14.dp))

            // 品牌徽章
            Box(
                modifier = Modifier
                    .size(72.dp)
                    .clip(RoundedCornerShape(22.dp))
                    .background(
                        Brush.linearGradient(
                            colors = listOf(Color(0xFF3B82F6), Color(0xFF0284C7))
                        )
                    ),
                contentAlignment = Alignment.Center
            ) {
                MochiLucideIcon("video", size = 34.dp, tint = Color.White)
            }

            Spacer(Modifier.height(16.dp))

            Text(
                text = "FnCam NVR",
                style = MochiTheme.textStyles.headlineMedium.copy(fontWeight = FontWeight.Bold),
                color = Color.White
            )
            Spacer(Modifier.height(4.dp))
            Text(
                text = "飞牛 NAS 智能监控客户端",
                style = MochiTheme.textStyles.bodySmall,
                color = Color(0xFF94A3B8)
            )

            Spacer(Modifier.height(28.dp))

            // 表单输入框（MochiTextField 胶囊风格）
            MochiTextField(
                value = address,
                onValueChange = {
                    address = it
                    if (addressError != null) addressError = null
                },
                modifier = Modifier.fillMaxWidth(),
                placeholder = "服务器地址，如 192.168.10.28:8090",
                enabled = !isLoading,
                error = addressError,
                keyboardOptions = KeyboardOptions(
                    keyboardType = KeyboardType.Uri,
                    imeAction = ImeAction.Next
                ),
                leading = { MochiLucideIcon("server", size = 18.dp) },
                trailing = {
                    MochiIconButton(
                        onClick = {
                            historyList = SessionPrefs.getHistory(context)
                            if (historyList.isEmpty()) {
                                Toast.makeText(context, "暂无历史服务器地址", Toast.LENGTH_SHORT).show()
                            } else {
                                historySheet.show()
                            }
                        },
                        style = MochiButtonStyle.Tonal,
                        size = MochiTextFieldDefaults.TrailingButtonSize
                    ) {
                        MochiLucideIcon("chevron-down", size = 18.dp, contentDescription = "历史地址")
                    }
                }
            )

            Spacer(Modifier.height(12.dp))

            MochiTextField(
                value = username,
                onValueChange = { username = it },
                modifier = Modifier.fillMaxWidth(),
                placeholder = "管理员账号",
                enabled = !isLoading,
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
                leading = { MochiLucideIcon("user", size = 18.dp) }
            )

            Spacer(Modifier.height(12.dp))

            MochiTextField(
                value = password,
                onValueChange = { password = it },
                modifier = Modifier.fillMaxWidth(),
                placeholder = "登录密码",
                enabled = !isLoading,
                secure = true,
                keyboardOptions = KeyboardOptions(
                    keyboardType = KeyboardType.Password,
                    imeAction = ImeAction.Done
                ),
                keyboardActions = KeyboardActions(onDone = { performLogin() }),
                leading = { MochiLucideIcon("lock", size = 18.dp) }
            )

            Spacer(Modifier.height(18.dp))

            // iOS 分组开关卡片（G2 连续曲率圆角 + 弹簧开关）
            MochiListSection(modifier = Modifier.fillMaxWidth()) {
                MochiListRow(
                    title = "HTTPS 加密连接",
                    subtitle = "外网反代 HTTPS 访问时开启",
                    trailing = {
                        MochiSwitch(
                            checked = useHttps,
                            onCheckedChange = { useHttps = it }
                        )
                    }
                )
                MochiListRow(
                    title = "记住登录状态",
                    subtitle = "下次打开自动检测并重连",
                    trailing = {
                        MochiSwitch(
                            checked = rememberLogin,
                            onCheckedChange = { rememberLogin = it }
                        )
                    }
                )
            }

            Spacer(Modifier.height(22.dp))

            MochiButton(
                onClick = { performLogin() },
                enabled = !isLoading,
                style = MochiButtonStyle.Filled,
                modifier = Modifier
                    .fillMaxWidth()
                    .height(50.dp)
            ) {
                Text(
                    text = statusMessage ?: "登 录",
                    style = MochiTheme.textStyles.labelLarge.copy(fontWeight = FontWeight.SemiBold)
                )
            }

            Spacer(Modifier.height(24.dp))
        }

        // 历史服务器选择底部弹窗（MochiSheet 液态玻璃）
        MochiSheet(state = historySheet) {
            MochiSheetHeader(title = "选择历史服务器")
            MochiSheetContent {
                MochiListSection {
                    historyList.forEach { acc ->
                        val proto = if (acc.useHttps) "HTTPS" else "HTTP"
                        MochiListRow(
                            title = acc.displayHost(),
                            subtitle = "${acc.username} · $proto",
                            chevron = true,
                            onClick = {
                                address = acc.displayHost()
                                username = acc.username
                                password = acc.password
                                useHttps = acc.useHttps
                                historySheet.hide()
                            }
                        )
                    }
                }
            }
        }

        // 连接高级设置弹窗（MochiSheet）
        MochiSheet(state = settingsSheet) {
            MochiSheetHeader(title = "连接与显示设置")
            MochiSheetContent {
                MochiListSection {
                    MochiListRow(
                        title = "预览时保持屏幕常亮",
                        trailing = {
                            MochiSwitch(
                                checked = keepScreenOn,
                                onCheckedChange = {
                                    keepScreenOn = it
                                    SessionPrefs.setKeepScreenOn(context, it)
                                }
                            )
                        }
                    )
                    MochiListRow(
                        title = "允许自签名 HTTPS 证书",
                        subtitle = "内网自签证书开启",
                        trailing = {
                            MochiSwitch(
                                checked = ignoreSsl,
                                onCheckedChange = {
                                    ignoreSsl = it
                                    SessionPrefs.setIgnoreSsl(context, it)
                                }
                            )
                        }
                    )
                }
            }
        }
    }
}
