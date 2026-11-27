import { useEffect, type ReactNode } from 'react'

// Páginas públicas exigidas pelo Google para liberar a integração com o Google Agenda a qualquer pessoa.
// Revise o texto com quem responde juridicamente pela Otimiza antes de publicar o app no Google.
const updatedAt = '27 de novembro de 2026'

function Section({ title, children }: { title: string; children: ReactNode }) {
  return <section className="legal__section"><h2>{title}</h2>{children}</section>
}

export function LegalPage({ kind, onNavigate, salesWhatsapp }: { kind: 'privacy' | 'terms'; onNavigate: (path: string) => void; salesWhatsapp: string }) {
  const isPrivacy = kind === 'privacy'
  useEffect(() => {
    document.title = isPrivacy ? 'Política de Privacidade — Otimiza AI CRM' : 'Termos de Uso — Otimiza AI CRM'
    document.querySelector('meta[name="robots"]')?.setAttribute('content', 'index,follow')
    window.scrollTo({ top: 0 })
  }, [isPrivacy])
  const contact = salesWhatsapp ? <a href={`https://wa.me/${salesWhatsapp}`} rel="noreferrer" target="_blank">WhatsApp da Otimiza AI</a> : <>o suporte dentro do CRM</>

  return <main className="legal">
    <nav className="legal__nav"><a href="/" onClick={(event) => { event.preventDefault(); onNavigate('/') }}>← Otimiza AI CRM</a><span>{isPrivacy ? <a href="/termos" onClick={(event) => { event.preventDefault(); onNavigate('/termos') }}>Termos de Uso</a> : <a href="/privacidade" onClick={(event) => { event.preventDefault(); onNavigate('/privacidade') }}>Política de Privacidade</a>}</span></nav>
    <article className="legal__page">
      <h1>{isPrivacy ? 'Política de Privacidade' : 'Termos de Uso'}</h1>
      <p className="legal__updated">Última atualização: {updatedAt}</p>

      {isPrivacy ? <>
        <p>O Otimiza AI CRM (“Otimiza”, “nós”) é um sistema para organizar atendimentos, leads e vendas de empresas, disponível em crm.otimizai.net.br. Esta política explica quais dados tratamos, para que servem e como você controla o uso deles, inclusive os dados da sua conta Google quando você conecta o Google Agenda.</p>

        <Section title="1. Quais dados tratamos">
          <ul>
            <li><b>Conta:</b> nome, e-mail e senha (guardada de forma criptografada) de quem usa o CRM, e o nome da empresa.</li>
            <li><b>Dados do atendimento da sua empresa:</b> leads, contatos, conversas de WhatsApp conectadas por você, vendas e horários marcados. Esses dados pertencem à empresa que usa o CRM, e nós os tratamos em nome dela.</li>
            <li><b>Dados de pagamento:</b> a cobrança é feita pelo Asaas. Não guardamos número de cartão.</li>
            <li><b>Dados técnicos:</b> registros de acesso e de erros, para segurança e funcionamento do serviço.</li>
          </ul>
        </Section>

        <Section title="2. Integração com o Google Agenda">
          <p>A integração é opcional e só começa quando o titular ou gerente da empresa clica em “Conectar Google Agenda” e autoriza o acesso na tela do Google. Pedimos apenas estas permissões:</p>
          <ul>
            <li><b>Ver e editar eventos nas suas agendas (calendar.events):</b> para criar o evento quando um horário é marcado no CRM, cancelá-lo quando o horário é cancelado, e consultar os horários já ocupados para mostrar apenas horários livres.</li>
            <li><b>Ver a lista das suas agendas (calendar.calendarlist.readonly):</b> para você escolher em qual agenda os horários serão marcados.</li>
            <li><b>Endereço de e-mail e identificação (userinfo.email, openid):</b> para mostrar, no CRM, qual conta Google está conectada.</li>
          </ul>
          <p><b>O que fazemos com esses dados:</b> o CRM cria, e cancela, os eventos que ele mesmo marcou, e lê os horários ocupados do dia consultado apenas para calcular os horários livres. Dos eventos existentes usamos somente o início, o fim e se o horário está ocupado; não guardamos título, descrição nem convidados, e não alteramos eventos que o CRM não criou. Também não acessamos e-mails, contatos, arquivos ou outros serviços do Google.</p>
          <p><b>Armazenamento e proteção:</b> guardamos a autorização de acesso (token) criptografada, e o horário marcado fica no CRM junto ao lead. As informações da agenda do Google não são exibidas a outras empresas.</p>
          <p><b>Uso Limitado:</b> o uso e a transferência, para qualquer outro aplicativo, das informações recebidas das APIs do Google pelo Otimiza AI CRM obedecerão à <a href="https://developers.google.com/terms/api-services-user-data-policy" rel="noreferrer" target="_blank">Política de Dados do Usuário dos Serviços de API do Google</a>, incluindo os requisitos de Uso Limitado. (Otimiza AI CRM’s use and transfer to any other app of information received from Google APIs will adhere to the Google API Services User Data Policy, including the Limited Use requirements.)</p>
          <p>Em especial: não vendemos dados do Google; não os usamos para publicidade; não os transferimos a terceiros, exceto quando necessário para prestar o serviço, cumprir a lei ou com a sua autorização; não os usamos para treinar modelos de inteligência artificial; e nenhuma pessoa lê esses dados, salvo com a sua autorização, por segurança ou por obrigação legal.</p>
          <p><b>Como desconectar:</b> em Configurações → Integrações → Google Agenda → Desconectar. Ao desconectar, revogamos o acesso no Google e apagamos a autorização guardada. Você também pode remover o acesso a qualquer momento em <a href="https://myaccount.google.com/permissions" rel="noreferrer" target="_blank">myaccount.google.com/permissions</a>. Os eventos já criados continuam na sua agenda do Google até que você os apague.</p>
        </Section>

        <Section title="3. Para que usamos os dados">
          <p>Para prestar o serviço contratado (organizar leads, conversas, vendas e horários), cobrar a assinatura, dar suporte, manter a segurança e cumprir obrigações legais. Os recursos de inteligência artificial do CRM analisam as conversas do WhatsApp da própria empresa para sugerir a etapa do lead e responder em nome dela; os dados do Google Agenda não são enviados a esses recursos.</p>
        </Section>

        <Section title="4. Com quem compartilhamos">
          <p>Apenas com prestadores necessários ao serviço, como hospedagem, processamento de pagamentos (Asaas), mensagens do WhatsApp conectado por você e inteligência artificial para as análises e respostas de conversas. Não vendemos dados pessoais.</p>
        </Section>

        <Section title="5. Por quanto tempo guardamos">
          <p>Enquanto a conta estiver ativa. Você pode pedir a exclusão da conta e dos dados a qualquer momento; apagamos ou anonimizamos o que não precisarmos manter por obrigação legal.</p>
        </Section>

        <Section title="6. Seus direitos (LGPD)">
          <p>Você pode pedir confirmação do tratamento, acesso, correção, exportação, exclusão dos seus dados e a revogação de consentimentos. Para exercer esses direitos, fale com a gente por {contact}.</p>
        </Section>

        <Section title="7. Segurança">
          <p>Usamos conexão criptografada, senhas e autorizações de acesso guardadas de forma criptografada e separação dos dados entre empresas. Nenhum sistema é totalmente imune; em caso de incidente relevante, avisaremos os afetados conforme a lei.</p>
        </Section>

        <Section title="8. Alterações e contato">
          <p>Podemos atualizar esta política; a data no topo mostra a versão atual. Dúvidas ou pedidos: {contact}.</p>
        </Section>
      </> : <>
        <p>Ao criar uma conta ou usar o Otimiza AI CRM, a empresa e quem a representa concordam com estes termos.</p>
        <Section title="1. O serviço"><p>O Otimiza AI CRM organiza leads, conversas de WhatsApp, vendas e horários marcados, com recursos opcionais de chatbot e de integração com o Google Agenda. Os recursos disponíveis dependem do plano contratado.</p></Section>
        <Section title="2. Conta e responsabilidades"><p>Você é responsável pela veracidade dos dados da conta, pela guarda da senha e pelo uso feito por quem tem acesso à sua empresa. Você deve ter o direito de tratar os dados dos seus clientes e atender às regras do WhatsApp e da LGPD no seu uso, sem enviar spam ou conteúdo ilegal.</p></Section>
        <Section title="3. Planos e pagamento"><p>A assinatura é cobrada pelo Asaas, conforme o plano e o número de WhatsApps escolhidos. O cancelamento pode ser feito a qualquer momento e vale a partir do fim do período já pago.</p></Section>
        <Section title="4. Google Agenda"><p>A integração só acontece com a sua autorização e pode ser desfeita quando você quiser. O CRM cria e cancela apenas os eventos que ele mesmo marcou. Veja os detalhes na <a href="/privacidade" onClick={(event) => { event.preventDefault(); onNavigate('/privacidade') }}>Política de Privacidade</a>.</p></Section>
        <Section title="5. Inteligência artificial"><p>As sugestões e respostas automáticas podem conter erros. Cabe à empresa revisar as vendas detectadas, os horários marcados e o que o chatbot responde em seu nome.</p></Section>
        <Section title="6. Disponibilidade e limites"><p>Buscamos manter o serviço disponível, mas podem ocorrer instabilidades de nossa infraestrutura ou de terceiros (WhatsApp, Google, provedores de pagamento). Não respondemos por perdas indiretas decorrentes dessas falhas, dentro do que a lei permitir.</p></Section>
        <Section title="7. Encerramento"><p>Podemos suspender contas que violem estes termos ou a lei. Você pode encerrar a sua e pedir a exclusão dos dados a qualquer momento.</p></Section>
        <Section title="8. Contato"><p>Dúvidas: {contact}.</p></Section>
      </>}
    </article>
  </main>
}
