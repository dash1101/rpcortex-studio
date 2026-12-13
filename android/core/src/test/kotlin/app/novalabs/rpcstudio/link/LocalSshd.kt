package app.novalabs.rpcstudio.link

import java.io.File
import java.net.ServerSocket
import java.nio.file.Files

/**
 * OpenSSH's own server, run as the current account on a free local port with a host key of its own,
 * for the tests that need a real SSH handshake. [forceCommand] stands in for the board's `link`
 * (the mock device, started in link mode); [addendum] is what follows the version in its banner
 * (a board says "RPCortex_2"). Tests that need it call [available] and skip without.
 */
class LocalSshd(private val forceCommand: String?, addendum: String = "RPCortex_2", authorizedKey: String? = null) : AutoCloseable {
    val dir: File = Files.createTempDirectory("sshd-test").toFile()
    val port: Int = ServerSocket(0).use { it.localPort }
    val log = File(dir, "sshd.log")
    private val proc: Process
    /** The SHA256 fingerprint of the host key it presents, as `ssh server fingerprint` shows one. */
    val fingerprint: String

    init {
        run("ssh-keygen", "-q", "-t", "ecdsa", "-b", "256", "-N", "", "-f", File(dir, "host").path)
        val blob = File(dir, "host.pub").readText().trim().split(" ")[1]
        fingerprint = sshFingerprint(java.util.Base64.getDecoder().decode(blob))
        authorizedKey?.let { File(dir, "ak").writeText(it + "\n") }
        File(dir, "ak").let { if (!it.exists()) it.writeText("") }
        File(dir, "sshd.cfg").writeText(buildString {
            appendLine("ListenAddress 127.0.0.1"); appendLine("Port $port")
            appendLine("HostKey ${File(dir, "host").path}"); appendLine("PidFile ${File(dir, "pid").path}")
            appendLine("UsePAM no"); appendLine("PasswordAuthentication yes"); appendLine("PubkeyAuthentication yes")
            appendLine("AuthorizedKeysFile ${File(dir, "ak").path}"); appendLine("StrictModes no")
            appendLine("VersionAddendum $addendum"); appendLine("LogLevel DEBUG1")
            if (forceCommand != null) appendLine("ForceCommand $forceCommand")
        })
        proc = ProcessBuilder("/usr/sbin/sshd", "-D", "-e", "-f", File(dir, "sshd.cfg").path)
            .redirectErrorStream(true).redirectOutput(log).start()
        val end = System.nanoTime() + 5_000_000_000L
        while (System.nanoTime() < end && !log.readText().contains("Server listening")) Thread.sleep(50)
        check(log.readText().contains("Server listening")) { "sshd did not start: " + log.readText().takeLast(300) }
    }

    private fun run(vararg cmd: String) {
        val p = ProcessBuilder(*cmd).redirectErrorStream(true).start()
        val out = p.inputStream.readBytes().decodeToString()
        check(p.waitFor() == 0) { "${cmd[0]} failed: $out" }
    }

    override fun close() { proc.destroy(); proc.waitFor(); dir.deleteRecursively() }

    companion object {
        fun available(): Boolean = File("/usr/sbin/sshd").canExecute() &&
            (System.getenv("PATH") ?: "").split(":").any { File(it, "ssh-keygen").canExecute() }

        /** The mock board's side of a session that runs `link` (core/src/test/python/mock_pipe.py). */
        fun mockLink(opts: String = """{"fw": true, "autolink": true}"""): String {
            val root = System.getProperty("studio.root")
            val script = File("src/test/python/mock_pipe.py").absolutePath
            return "python3 $script $root '$opts'"
        }
    }
}
