package app.exactly

import com.google.android.gms.tapandpay.TapAndPay
import com.google.android.gms.tapandpay.issuer.ListTokensRequest
import com.google.android.gms.tasks.Tasks
import com.meawallet.mpp.MeaPushProvisioning
import com.meawallet.mpp.MppCardDataParameters
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.Dispatchers // cspell:ignore kotlinx
import kotlinx.coroutines.withContext // cspell:ignore kotlinx

class Tokenization : Module() {
  private val context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("Tokenization")

    AsyncFunction("encrypt") Coroutine
      { id: String, secret: String, wallet: String, device: String, session: String? ->
        withContext(Dispatchers.IO) {
          MeaPushProvisioning.initialize(context)
          val card = MppCardDataParameters.withCardSecret(id, secret)
          val data =
            MeaPushProvisioning.GooglePay.getTokenizationData(card, wallet, device, session, session != null, context)
          mapOf(
            "googleOpaquePaymentCard" to data.googleOpaquePaymentCard,
            "opaquePaymentCard" to data.opaquePaymentCard
          )
        }
      }

    AsyncFunction("issuer") Coroutine { lastFour: String ->
      withContext(Dispatchers.IO) {
        Tasks.await(TapAndPay.getClient(context).listTokens(ListTokensRequest.Builder().build()))
          .find { it.fpanLastFour == lastFour }?.issuerName // cspell:ignore fpan
      }
    }
  }
}
