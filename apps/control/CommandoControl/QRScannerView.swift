import AVFoundation
import SwiftUI
import UIKit
import VisionKit

/// The camera, looking for a "Pair a phone" code. Other QR codes are ignored.
struct QRScannerView: View {
    let onLink: (PairingLink) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var allowed: Bool?

    var body: some View {
        NavigationStack {
            Group {
                if allowed == true, DataScannerViewController.isSupported {
                    CodeCamera(onLink: onLink).ignoresSafeArea()
                } else if allowed != nil {
                    VStack(spacing: 12) {
                        Text(DataScannerViewController.isSupported
                            ? "Commando Control may not use the camera. Allow it in Settings, or go back and type the address."
                            : "This device cannot scan codes. Go back and type the address.")
                            .multilineTextAlignment(.center)
                        if DataScannerViewController.isSupported, let settings = URL(string: UIApplication.openSettingsURLString) {
                            Link("Open Settings", destination: settings)
                        }
                    }
                    .padding()
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .navigationTitle("Scan the code")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
        }
        .task { allowed = await AVCaptureDevice.requestAccess(for: .video) }
    }
}

private struct CodeCamera: UIViewControllerRepresentable {
    let onLink: (PairingLink) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(onLink: onLink) }

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])])
        scanner.delegate = context.coordinator
        return scanner
    }

    func updateUIViewController(_ scanner: DataScannerViewController, context: Context) {
        try? scanner.startScanning()
    }

    @MainActor
    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        private var onLink: ((PairingLink) -> Void)?
        init(onLink: @escaping (PairingLink) -> Void) { self.onLink = onLink }

        func dataScanner(_ scanner: DataScannerViewController, didAdd items: [RecognizedItem], allItems: [RecognizedItem]) {
            for case .barcode(let code) in items {
                guard let link = code.payloadStringValue.flatMap(PairingLink.init) else { continue }
                scanner.stopScanning()
                // A code works once, so it is reported once.
                onLink?(link)
                onLink = nil
                return
            }
        }
    }
}
