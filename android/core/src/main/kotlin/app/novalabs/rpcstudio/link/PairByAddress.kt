package app.novalabs.rpcstudio.link

import com.jcraft.jsch.HostKey
import com.jcraft.jsch.HostKeyRepository
import com.jcraft.jsch.JSch
import com.jcraft.jsch.JSchException
import com.jcraft.jsch.UserInfo

/**
 * Pairing a board by its address: a host name or IP and a port, for a board no scan reaches (another
 * network, or a tailnet: a 100.x address works because the board's SSH server is reachable there).
 *
 * The same trust as the other two ways, in the order the desktop app uses:
 *  1. [look] reads the board's SSH host key during the key exchange and stops there: no account,
 *     no password and no command has been sent. The person checks the fingerprint it shows against
 *     `ssh server fingerprint` on the board.
 *  2. [pair] signs in with the account's password, only to a board presenting that fingerprint,
 *     runs link mode over the session, puts this app's key in the account's authorized_keys, and
 *     closes. From then on the board connects with the key, like any paired board. The password is
 *     used for that one sign-in and is not kept.
 */
object PairByAddress {
    /** A checked address. */
    data class Target(val host: String, val port: Int)

    data class Seen(val target: Target, val fingerprint: String, val banner: String)

    private val HOST = Regex("^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$")
    private val IPV6 = Regex("^[0-9A-Fa-f:.]{2,45}$")
    private val ACCOUNT = Regex("^[A-Za-z0-9_.-]{1,32}$")
    private val FINGERPRINT = Regex("^SHA256:[A-Za-z0-9+/]{43}$")

    fun validAccount(s: String) = ACCOUNT.matches(s)
    fun validFingerprint(s: String) = FINGERPRINT.matches(s)

    /**
     * What was typed, as an address: "100.64.1.2", "board.tail1234.ts.net", "10.0.0.7:2222",
     * "[fd7a::1]:22", with the port also given on its own. 22 when none. Checked before anything is
     * sent, so a typo is a sentence and not a wait.
     */
    fun parse(text: String, portText: String = ""): Target {
        var host = text.trim()
        var port = 22
        val bracket = Regex("^\\[([^\\]]+)](?::(\\d+))?$").find(host)
        if (bracket != null) {
            host = bracket.groupValues[1]
            bracket.groupValues[2].takeIf { it.isNotEmpty() }?.let { port = it.toInt() }
        } else if (host.count { it == ':' } == 1) {
            val (h, p) = host.split(":")
            host = h
            port = p.toIntOrNull() ?: throw RpcError("'$p' is not a port.")
        }
        if (portText.isNotBlank()) port = portText.trim().toIntOrNull() ?: throw RpcError("'${portText.trim()}' is not a port.")
        if (host.isEmpty()) throw RpcError("Type the board's address: an IP address, or a name.")
        val v6 = ':' in host
        if (v6 && !IPV6.matches(host) || !v6 && !HOST.matches(host)) throw RpcError("'$host' is not an address.")
        if (port < 1 || port > 65535) throw RpcError("A port is 1 to 65535.")
        return Target(host, port)
    }

    /** Whether an address is on a tailnet: Tailscale's 100.64.0.0/10, or a MagicDNS name. */
    fun isTailnet(host: String): Boolean {
        val m = Regex("^100\\.(\\d+)\\.\\d+\\.\\d+$").find(host)
        if (m != null) return m.groupValues[1].toInt() in 64..127
        return host.endsWith(".ts.net")
    }

    /** Records the key the board shows, and refuses it: the key exchange ends there. */
    private class Capture : HostKeyRepository {
        var seen: String? = null
        override fun check(host: String?, key: ByteArray?): Int {
            if (key != null) seen = sshFingerprint(key)
            return HostKeyRepository.CHANGED          // stops the connect before any sign-in
        }
        override fun add(hostkey: HostKey?, ui: UserInfo?) {}
        override fun remove(host: String?, type: String?) {}
        override fun remove(host: String?, type: String?, key: ByteArray?) {}
        override fun getKnownHostsRepositoryID(): String = "capture"
        override fun getHostKey(): Array<HostKey> = emptyArray()
        override fun getHostKey(host: String?, type: String?): Array<HostKey> = emptyArray()
    }

    /** Step 1: the board's host key fingerprint, and what the server called itself. Sends nothing
     *  past the key exchange. A server that is not an RPCortex board is refused. */
    fun look(t: Target, timeoutMs: Int = 8000): Seen {
        val cap = Capture()
        val jsch = JSch()
        jsch.hostKeyRepository = cap
        val s = jsch.getSession("probe", t.host, t.port)
        s.setConfig("StrictHostKeyChecking", "yes")
        s.setConfig("server_host_key", "ecdsa-sha2-nistp256")
        try {
            s.connect(timeoutMs)
            throw RpcError("The board at ${t.host} did not show a key.")       // cannot happen: the check refuses
        } catch (e: JSchException) {
            val banner = try { s.serverVersion ?: "" } catch (_: Exception) { "" }
            val fp = cap.seen
            if (fp == null) {
                val m = (e.message ?: "").lowercase()
                throw when {
                    "timeout" in m || e.cause is java.net.SocketTimeoutException -> RpcError(
                        "Nothing answered at ${t.host}:${t.port}. Check the address, that the board is on, and that its SSH server is on ('sudo ssh server on').")
                    e.cause is java.net.ConnectException -> RpcError(
                        "${t.host} refused the connection on port ${t.port}: the board's SSH server may be off ('sudo ssh server on'), or the port is another one.")
                    e.cause is java.net.UnknownHostException -> RpcError("${t.host} could not be found.")
                    else -> RpcError("${t.host}:${t.port} did not show an SSH host key the board uses (ECDSA P-256): ${e.message}")
                }
            }
            if ("RPCortex" !in banner) throw RpcError(
                "${t.host}:${t.port} is an SSH server, but not an RPCortex board (it says '${banner.removePrefix("SSH-2.0-")}').")
            return Seen(t, fp, banner)
        } finally {
            try { s.disconnect() } catch (_: Exception) { }
        }
    }

    /**
     * Step 2: pair with the account's password, only to a board that shows [fingerprint] (the one
     * [look] saw and the person checked). Returns the board as the app keeps it; connect with the
     * key after. Nothing about the password is kept or written into any message.
     */
    fun pair(t: Target, user: String, password: String, fingerprint: String, key: SshKey,
             timing: Timing = Timing()): Paired {
        if (!validFingerprint(fingerprint)) throw RpcError("The board's host key was not seen, so there is nothing to check it against: look at the board again.")
        if (!validAccount(user)) throw RpcError("That is not an account name.")
        if (password.isEmpty() || password.length > 256) throw RpcError("Type the account's password: an account with no password cannot sign in over the network.")
        val transport = SshTransport(t.host, t.port, user, SshAuth.Password(password), fingerprint)
        val d = Device(transport, timing = timing)
        try {
            d.connectLinked()
            return Pairing.pair(d, key, reached = t, expectedFingerprint = fingerprint)
        } finally {
            d.close()
        }
    }
}
