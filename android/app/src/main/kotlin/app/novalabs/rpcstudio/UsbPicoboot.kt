package app.novalabs.rpcstudio

import android.hardware.usb.UsbConstants
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbDeviceConnection
import android.hardware.usb.UsbEndpoint
import android.hardware.usb.UsbInterface
import android.hardware.usb.UsbManager
import app.novalabs.rpcstudio.flash.BootPipe
import app.novalabs.rpcstudio.link.RpcError

/**
 * The PICOBOOT vendor interface of an RP2040 or RP2350 in BOOTSEL, over Android's USB host API.
 * The interface and endpoints are picked the way picotool does (picoboot_connection.c): interface 0
 * on a device with one interface, else interface 1, which must be vendor class (0xff) with a bulk OUT
 * and a bulk IN endpoint. DEVICE-UNCONFIRMED: never run against a board from a phone.
 */
class UsbPicoboot(manager: UsbManager, device: UsbDevice) : BootPipe {
    private val conn: UsbDeviceConnection
    private val iface: UsbInterface
    private val outEp: UsbEndpoint
    private val inEp: UsbEndpoint

    init {
        val index = if (device.interfaceCount == 1) 0 else 1
        if (index >= device.interfaceCount) throw RpcError("This board in BOOTSEL has no PICOBOOT interface.")
        iface = device.getInterface(index)
        if (iface.interfaceClass != UsbConstants.USB_CLASS_VENDOR_SPEC || iface.endpointCount != 2)
            throw RpcError("This board in BOOTSEL has no PICOBOOT interface (its USB boot ROM may have it switched off).")
        var o: UsbEndpoint? = null; var i: UsbEndpoint? = null
        for (e in 0 until iface.endpointCount) {
            val ep = iface.getEndpoint(e)
            if (ep.direction == UsbConstants.USB_DIR_OUT) o = ep else i = ep
        }
        outEp = o ?: throw RpcError("The PICOBOOT interface has no OUT endpoint.")
        inEp = i ?: throw RpcError("The PICOBOOT interface has no IN endpoint.")
        conn = manager.openDevice(device) ?: throw RpcError("Android did not let the app open the board (permission).")
        if (!conn.claimInterface(iface, true)) { conn.close(); throw RpcError("Another program has the board's boot interface.") }
    }

    // bmRequestType: vendor (0x40) | recipient interface (0x01), plus 0x80 for device to host
    override fun controlOut(request: Int) {
        val n = conn.controlTransfer(0x41, request, 0, iface.id, null, 0, 1000)
        if (n < 0) throw RpcError("The board refused the USB control request $request.")
    }

    override fun controlIn(request: Int, length: Int): ByteArray {
        val b = ByteArray(length)
        val n = conn.controlTransfer(0xC1, request, 0, iface.id, b, length, 1000)
        if (n < 0) throw RpcError("The board did not answer the USB control request $request.")
        return b.copyOf(n)
    }

    override fun bulkOut(data: ByteArray, timeoutMs: Int) {
        val n = conn.bulkTransfer(outEp, data, data.size, timeoutMs)
        if (n < 0 || n != data.size) throw RpcError("The board did not take $n of ${data.size} bytes.")
    }

    override fun bulkIn(max: Int, timeoutMs: Int): ByteArray {
        val b = ByteArray(max)
        val n = conn.bulkTransfer(inEp, b, max, timeoutMs)
        if (n < 0) throw RpcError("The board did not answer on its boot interface.")
        return b.copyOf(n)
    }

    override fun close() {
        try { conn.releaseInterface(iface) } catch (_: Exception) { }
        conn.close()
    }

    companion object {
        const val VID = 0x2E8A
        const val PID_RP2040 = 0x0003; const val PID_RP2350 = 0x000F

        fun isBootsel(d: UsbDevice) = d.vendorId == VID && (d.productId == PID_RP2040 || d.productId == PID_RP2350)

        /** Boards in BOOTSEL that are plugged in. */
        fun boards(manager: UsbManager): List<UsbDevice> = manager.deviceList.values.filter { isBootsel(it) }
    }
}
